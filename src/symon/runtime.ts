// The Symon target: chat on the owner's own engine, by the two routes the organization's connector plugin uses.
//   1. The model manager daemon is running: send CHAT down its FIFO, so the model is never loaded twice.
//   2. It isn't: start symon-stdio ourselves and stream from it.
import * as path from "node:path";
import OpenAI from "openai";
import { runTool, type Request, type Usage } from "../inference";
import { codeSearch, managerCommand, probe, type CodeMatch, type EngineStatus } from "./engine";
import { launch, symonConfig, type SymonConfig } from "./host";
import { SymonStdio, type Ready } from "./stdio";

const MAX_STEPS = 8;
const count = (n: number) => n.toLocaleString("en");

export class Symon {
  private stdio?: SymonStdio;
  private ready?: Ready;
  private idle?: ReturnType<typeof setTimeout>;
  private cached?: { at: number; status: EngineStatus };
  private found?: { key: string; paths: NonNullable<EngineStatus["paths"]> };
  private managerQueue: Promise<unknown> = Promise.resolve();

  /** Reads the engine's state. It never touches the manager's FIFO, so it is safe to call often. */
  async status(maxAgeMs = 0, signal?: AbortSignal): Promise<EngineStatus> {
    if (this.cached && Date.now() - this.cached.at < maxAgeMs) return this.cached.status;
    let status: EngineStatus;
    try {
      const cfg = symonConfig();
      status = await probe(cfg, signal);
      if (status.paths) this.found = { key: JSON.stringify(cfg.candidates), paths: status.paths };
    } catch (e) {
      status = { reachable: false, error: (e as Error).message, managerActive: false, binaryOk: false, modelOk: false, filterOk: false, models: [] };
    }
    this.cached = { at: Date.now(), status };
    return status;
  }

  /** The settings, with each program's path as the last probe found it on the engine host. */
  config(): SymonConfig {
    const cfg = symonConfig();
    return this.found?.key === JSON.stringify(cfg.candidates) ? { ...cfg, ...this.found.paths } : cfg;
  }

  /** True when the next message goes through the model manager and not a process of our own. */
  viaManager(status: EngineStatus): boolean {
    return status.managerActive && !this.stdio?.alive;
  }

  usable(status: EngineStatus): boolean {
    return status.reachable && (status.managerActive || (status.binaryOk && status.modelOk) || Boolean(this.stdio?.alive));
  }

  /** The context size the next message will run with, and the most tokens its reply may use. */
  window(status: EngineStatus): { ctx: number; maxTokens: number } {
    const cfg = this.config();
    const ctx = this.viaManager(status)
      ? status.resident?.ctx || status.models.find((m) => m.key === cfg.defaultModel)?.ctx || 2048
      : (this.stdio?.alive && this.ready?.slot_n_ctx) || cfg.ctx;
    return { ctx, maxTokens: Math.min(cfg.maxTokens, Math.floor(ctx / 2)) };
  }

  /**
   * Sends one command to the model manager, one at a time and always to the end.
   * The daemon can't cancel a command and answers every client on one shared pipe, so a command
   * that was sent keeps its reader until the reply comes, even if the user has stopped waiting.
   * Otherwise the next command would be handed the reply to this one.
   */
  private manager(cfg: SymonConfig, command: string, timeoutSec: number, signal?: AbortSignal): Promise<any> {
    const result = this.managerQueue.then(() => {
      signal?.throwIfAborted();
      return managerCommand(cfg, command, timeoutSec);
    });
    this.managerQueue = result.catch(() => {});
    if (!signal) return result;
    return new Promise((resolve, reject) => {
      const abort = () => reject(new DOMException("The request was stopped.", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }

  async chat(req: Request): Promise<Usage> {
    const status = await this.status(0, req.signal);
    const cfg = this.config();
    if (!status.reachable) throw new Error(`Symon's host, ${cfg.where}, can't be reached: ${status.error}`);
    const { ctx, maxTokens } = this.window(status);
    return this.viaManager(status) ? this.throughManager(req, cfg, ctx, maxTokens) : this.direct(req, cfg, status, maxTokens);
  }

  /** One CHAT command to the daemon. Its reply comes whole, and it takes no tools. */
  private async throughManager(req: Request, cfg: SymonConfig, ctx: number, maxTokens: number): Promise<Usage> {
    const messages = [
      { role: "system", content: `${cfg.identity}\n\n${req.plainSystem ?? req.system}` },
      ...req.history.flatMap((t) => [{ role: "user", content: t.user }, { role: "assistant", content: t.assistant }]),
      { role: "user", content: req.prompt },
    ];
    const payload = { messages, max_tokens: maxTokens, temperature: cfg.temperature };
    const reply = await this.manager(cfg, `CHAT ${JSON.stringify(payload)}`, 300, req.signal);
    req.onText(String(reply.content ?? ""));
    const detail = [String(reply.model ?? "symon"), `context ${count(Number(reply.ctx_size) || ctx)}`];
    if (Number(reply.latency_ms) > 0) detail.push(`${(Number(reply.latency_ms) / 1000).toFixed(1)} s`);
    detail.push("through the model manager");
    return {
      input: Number(reply.usage?.prompt_tokens) || 0,
      output: Number(reply.usage?.completion_tokens) || 0,
      detail: detail.join(" · "),
    };
  }

  /** Our own symon-stdio process, driven by the OpenAI SDK over the pipe. Streams, and can call tools. */
  private async direct(req: Request, cfg: SymonConfig, status: EngineStatus, maxTokens: number): Promise<Usage> {
    const stdio = await this.engine(cfg, status);
    clearTimeout(this.idle);
    const stop = () => void this.unload();
    req.signal.addEventListener("abort", stop, { once: true });
    try {
      const client = new OpenAI({
        apiKey: "symon-stdio",
        baseURL: "http://symon.stdio/v1",
        fetch: stdio.fetch,
        maxRetries: 0,
        timeout: 30 * 60_000,
      });
      const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
        { role: "system", content: `${cfg.identity}\n\n${req.tools.length ? req.system : (req.plainSystem ?? req.system)}` },
        ...req.history.flatMap((t): OpenAI.Chat.ChatCompletionMessageParam[] => [
          { role: "user", content: t.user },
          { role: "assistant", content: t.assistant },
        ]),
        { role: "user", content: req.prompt },
      ];
      const tools = req.tools.map((t) => ({
        type: "function" as const,
        function: { name: t.name, description: t.description, parameters: { ...t.parameters } },
      }));
      const usage = { input: 0, output: 0 };
      let speed = 0;
      let cut = false;
      let unfinished = false;

      for (let step = 0; step < MAX_STEPS; step++) {
        const stream = client.chat.completions.stream(
          {
            model: "symon",
            messages,
            max_tokens: maxTokens,
            temperature: cfg.temperature,
            stream_options: { include_usage: true },
            ...(tools.length > 0 && { tools }),
            // Passed through to the chat template, as the organization's connector plugin does.
            ...({ chat_template_kwargs: { enable_thinking: false } } as object),
          },
          { signal: req.signal },
        );
        stream.on("content", (delta) => req.onText(delta));
        // The engine reports its own measured speed on the last chunk.
        stream.on("chunk", (chunk) => {
          const perSecond = Number((chunk as { timings?: { predicted_per_second?: number } }).timings?.predicted_per_second);
          if (perSecond > 0) speed = perSecond;
        });
        const completion = await stream.finalChatCompletion();
        usage.input += completion.usage?.prompt_tokens ?? 0;
        usage.output += completion.usage?.completion_tokens ?? 0;

        const choice = completion.choices[0];
        const calls = (choice?.message.tool_calls ?? []).filter((c) => c.type === "function");
        unfinished = Boolean(choice) && calls.length > 0;
        if (!unfinished) {
          cut = choice?.finish_reason === "length";
          break;
        }
        messages.push({ role: "assistant", content: choice.message.content, tool_calls: calls });
        for (const call of calls) {
          let args: unknown;
          try { args = JSON.parse(call.function.arguments); } catch { args = {}; }
          messages.push({ role: "tool", tool_call_id: call.id, content: await runTool(req, call.function.name, args) });
        }
        req.onText("\n\n");
      }

      const detail = [path.posix.basename(cfg.gguf, ".gguf"), `context ${count(this.ready?.slot_n_ctx || cfg.ctx)}`];
      if (speed > 0) detail.push(`${speed.toFixed(1)} tokens/s`);
      if (cut) detail.push("cut off at the reply's token limit");
      if (unfinished) detail.push(`stopped after ${MAX_STEPS} rounds of tool calls`);
      return { ...usage, detail: detail.join(" · ") };
    } finally {
      req.signal.removeEventListener("abort", stop);
      if (cfg.idleMinutes > 0 && this.stdio) {
        this.idle = setTimeout(() => void this.unload(), cfg.idleMinutes * 60_000);
        this.idle.unref?.();
      }
    }
  }

  private async engine(cfg: SymonConfig, status: EngineStatus): Promise<SymonStdio> {
    if (this.stdio?.alive) return this.stdio;
    if (!status.binaryOk) throw new Error(`symon-stdio wasn't found on ${cfg.where} at ${cfg.stdioBin}.`);
    if (!status.modelOk) throw new Error(`The model file wasn't found on ${cfg.where} at ${cfg.gguf}.`);
    const free = status.vram?.freeMib;
    if (free !== undefined && free < cfg.minFreeVramMib) {
      throw new Error(`Symon needs ${count(cfg.minFreeVramMib)} MiB of free VRAM to load, and ${count(free)} MiB is free.`);
    }
    // The same arguments the organization's connector plugin starts it with, minus the vision projector: this panel sends text only.
    const args = [cfg.stdioBin, "-m", cfg.gguf, "--alias", "symon", "-np", "1", "-c", String(cfg.ctx), "-ngl", "99", "--flash-attn", "on"];
    const stdio = new SymonStdio(() => launch(cfg, args, cfg.libDir || path.posix.dirname(cfg.stdioBin)));
    this.ready = await stdio.connect();
    this.stdio = stdio;
    this.cached = undefined;
    return stdio;
  }

  /** Ends our own engine process and frees its VRAM. The daemon's model, if any, is left alone. */
  async unload(): Promise<void> {
    clearTimeout(this.idle);
    const stdio = this.stdio;
    this.stdio = undefined;
    this.ready = undefined;
    this.cached = undefined;
    await stdio?.stop();
  }

  /** Asks the model manager to hot-swap to another model in its registry. */
  async swap(key: string): Promise<string> {
    const status = await this.status();
    const cfg = this.config();
    if (!status.managerActive) throw new Error("The model manager isn't running, so there is nothing to swap.");
    if (!status.models.some((m) => m.key === key)) throw new Error(`The model manager has no model called ${key}.`);
    const reply = await this.manager(cfg, `SWAP ${key}`, 180);
    this.cached = undefined;
    const ms = Number(reply.total_swap_ms ?? reply.load_ms);
    return `Symon is now ${reply.model ?? key}${ms > 0 ? `, swapped in ${(ms / 1000).toFixed(1)} s` : ""}.`;
  }

  /**
   * Reloads the model manager's model with another context size. The manager's own VRAM fit
   * decides what is allowed, and a model that a job has leased VRAM from is left alone.
   */
  async resize(want: number | "fit"): Promise<string> {
    const status = await this.status();
    const cfg = this.config();
    if (!status.managerActive) throw new Error("The model manager isn't running, so it has no model to resize.");
    const state = await this.manager(cfg, "STATUS", 30);
    const leases: unknown[] = Array.isArray(state.watchdog?.active_leases) ? state.watchdog.active_leases : [];
    if (leases.length > 0) {
      throw new Error(`A job holds a VRAM lease (${leases.join(", ")}), so Symon's model was left as it is. Try again when the job is done.`);
    }
    const key = String(state.active_model ?? cfg.defaultModel);
    if (!/^[A-Za-z0-9._-]+$/.test(key)) throw new Error("The model manager reported a model name that can't be used in a command.");
    const fit = await this.manager(cfg, "LLMFIT", 60);
    const row = (Array.isArray(fit.models) ? fit.models : []).find((m: { key?: string }) => m.key === key);
    if (!row) throw new Error(`The model manager has no VRAM fit for ${key}.`);
    const target = Math.round(Number(fit.target_vram_mib));
    let reply: { ctx_size?: number };
    if (want === "fit") {
      reply = await this.manager(cfg, `AUTO_VRAM ${key} ${target}`, 600);
    } else {
      const most = Number(row.recommended_ctx);
      if (want > most) {
        throw new Error(
          `A ${count(want)}-token context doesn't fit the model manager's ${count(target)} MiB VRAM target for ${key}. The most that fits is ${count(most)}.`,
        );
      }
      reply = await this.manager(cfg, `LOAD ${key} ${Math.floor(want)}`, 300);
    }
    this.cached = undefined;
    return `Symon's context is now ${count(Number(reply.ctx_size))} tokens.`;
  }

  search(query: string, maxChars: number, signal?: AbortSignal): Promise<{ context: string; matches: CodeMatch[] }> {
    return codeSearch(this.config(), query, maxChars, signal);
  }
}
