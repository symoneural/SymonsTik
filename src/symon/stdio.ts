// Talks to a symon-stdio process in its own protocol: one JSON object per line on stdin and stdout.
// `fetch` here plugs into the OpenAI SDK, so the SDK builds and parses chat completions as usual
// while the bytes travel down a pipe. No HTTP server and no TCP port are involved.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as readline from "node:readline";

export interface Ready { model: string; slot_n_ctx: number; has_mtmd: boolean }
interface Event { id?: string; event: string; status?: number; chunk?: string; body?: unknown; error?: unknown; [k: string]: unknown }

const OPS: Record<string, string> = {
  "/chat/completions": "chat_completions",
  "/completions": "completions",
  "/embeddings": "embeddings",
  "/models": "models",
};
const json = (status: number, body: unknown) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class SymonStdio {
  private proc?: ChildProcessWithoutNullStreams;
  private starting?: Promise<Ready>;
  private readonly pending = new Map<string, (event: Event) => void>();
  private stderrTail: string[] = [];
  private seq = 0;

  constructor(private readonly start: () => ChildProcessWithoutNullStreams) {}

  get alive(): boolean {
    return Boolean(this.proc) && this.proc!.exitCode === null && !this.proc!.killed;
  }

  /** Starts the engine if it isn't running and waits for its "ready" line. */
  connect(timeoutMs = 90_000): Promise<Ready> {
    if (this.alive && this.starting) return this.starting;
    this.starting = new Promise<Ready>((resolve, reject) => {
      const proc = (this.proc = this.start());
      this.stderrTail = [];
      let settled = false;
      const fail = (message: string) => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error(message)); }
        for (const [, deliver] of this.pending) deliver({ event: "error", status: 502, error: message });
        this.pending.clear();
      };
      const timer = setTimeout(() => { proc.kill("SIGKILL"); fail("Timed out waiting for symon-stdio to load the model."); }, timeoutMs);

      readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
        let event: Event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.event === "ready" && !settled) {
          settled = true;
          clearTimeout(timer);
          return resolve({ model: String(event.model ?? "symon"), slot_n_ctx: Number(event.slot_n_ctx) || 0, has_mtmd: event.has_mtmd === true });
        }
        if (event.id !== undefined) this.pending.get(String(event.id))?.(event);
        else if (event.event === "error") fail(String(event.error));
      });
      readline.createInterface({ input: proc.stderr, crlfDelay: Infinity }).on("line", (line) => {
        if (line.trim()) this.stderrTail = [...this.stderrTail.slice(-9), line.trim()];
      });
      proc.stdin.on("error", () => {});
      proc.on("error", (e) => fail(`symon-stdio couldn't start: ${e.message}`));
      proc.on("close", (code) => {
        if (this.proc === proc) this.proc = undefined;
        fail(this.stderrTail.at(-1) ?? `symon-stdio exited with code ${code}`);
      });
    });
    this.starting.catch(() => {});
    return this.starting;
  }

  /** A fetch for the OpenAI SDK that sends the request to symon-stdio instead of over the network. */
  readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const op = OPS[url.pathname.replace(/^\/v1/, "")];
    if (!op) return json(404, { error: { message: `symon-stdio has no operation for ${url.pathname}` } });
    const raw = init?.body;
    const body = raw == null ? undefined : JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw as ArrayBuffer).toString("utf8"));
    const signal = init?.signal ?? undefined;
    signal?.throwIfAborted();
    try {
      await this.connect();
    } catch (e) {
      return json(503, { error: { message: (e as Error).message } });
    }

    const id = `tik-${++this.seq}`;
    return new Promise<Response>((resolve, reject) => {
      const encoder = new TextEncoder();
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
      const finish = () => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const abort = () => {
        finish();
        const reason = new DOMException("The request was stopped.", "AbortError");
        if (stream) stream.error(reason); else reject(reason);
      };
      signal?.addEventListener("abort", abort, { once: true });

      this.pending.set(id, (event) => {
        if (event.event === "chunk") {
          if (!stream) {
            const readable = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller; } });
            resolve(new Response(readable, { status: event.status ?? 200, headers: { "content-type": "text/event-stream" } }));
          }
          stream!.enqueue(encoder.encode(String(event.chunk ?? "")));
        } else if (event.event === "done") {
          finish();
          if (stream) stream.close(); else resolve(new Response("", { status: event.status ?? 200, headers: { "content-type": "text/event-stream" } }));
        } else if (event.event === "result") {
          finish();
          resolve(json(event.status ?? 200, event.body ?? {}));
        } else if (event.event === "error") {
          finish();
          const message = String(event.error ?? "symon-stdio error");
          if (stream) stream.error(new Error(message)); else resolve(json(event.status ?? 500, { error: { message } }));
        }
      });
      this.proc!.stdin.write(`${JSON.stringify({ id, op, body })}\n`);
    });
  };

  /** Ends the engine process. symon-stdio has no per-request cancel, so this is also how a generation stops. */
  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return;
    const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
    proc.stdin.write(`${JSON.stringify({ id: "stop", op: "shutdown" })}\n`);
    const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
    await closed;
    clearTimeout(timer);
  }
}
