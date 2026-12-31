// Runs one question against Claude or an OpenAI model, including any tool calls it makes.
// The Symon target has its own runner in symon/runtime.ts and shares these types.
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";

export type Provider = "claude" | "openai" | "symon";
export type CloudProvider = Exclude<Provider, "symon">;
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export interface Turn { user: string; assistant: string }
export interface Tool {
  name: string;
  description: string;
  parameters: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  run(input: Record<string, string>): Promise<string>;
}
export interface Request {
  provider: Provider;
  model: string;
  effort?: Effort;
  maxOutputTokens?: number;
  maxRetries?: number;
  system: string;
  /** The system prompt to use where tools can't run. */
  plainSystem?: string;
  history: Turn[];
  prompt: string;
  tools: Tool[];
  signal: AbortSignal;
  onText(delta: string): void;
}
export interface Usage { input: number; output: number; detail?: string; model?: string }

const MAX_STEPS = 100;
const KEY_NAME: Record<CloudProvider, string> = { claude: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };
export const hasKey = (p: CloudProvider) => Boolean(process.env[KEY_NAME[p]]?.trim());
export const keyHint = (p: CloudProvider) =>
  `The editor can't see ${KEY_NAME[p]}. Fully quit the IDE and launch it from a terminal where the variable is exported.`;

// Keep credentials out of prompts, including manually attached files and selections.
export function containsKey(text: string): boolean {
  return Object.values(KEY_NAME).some((name) => {
    const key = process.env[name]?.trim();
    return key && text.includes(key);
  });
}

export function errorText(e: unknown, provider: Provider): string {
  if (provider === "openai" && e instanceof OpenAI.APIError) {
    if (e.status === 401) return "OpenAI rejected OPENAI_API_KEY (401). Check the exported key and restart the IDE.";
    if (e.status === 403 || e.status === 404) return `OpenAI returned ${e.status}. Check project permissions and model access.`;
    if (e.status === 429) return e.code === "insufficient_quota"
      ? "OpenAI API quota exhausted (429). Check your API billing and project limits."
      : "OpenAI rate limit reached (429). Try again in a moment.";
  }
  const message = e instanceof Error ? e.message : "The request failed.";
  return containsKey(message) ? "The request failed. Error details contained a configured API key." : message;
}

export async function ask(req: Request): Promise<Usage> {
  if (req.provider === "symon") throw new Error("Symon runs through symon/runtime.ts.");
  if (!hasKey(req.provider)) throw new Error(keyHint(req.provider));
  return req.provider === "claude" ? askClaude(req) : askOpenAI(req);
}

// Use the chat streaming path without passing the editor, conversation or edit tool.
export async function testAstra(signal: AbortSignal): Promise<Usage> {
  let answer = "";
  const usage = await ask({
    provider: "openai", model: "gpt-6.3-astra", effort: "low", maxOutputTokens: 512, maxRetries: 0,
    system: "This is a connection test.", prompt: "Reply with exactly ASTRA_OK.",
    history: [], tools: [], signal, onText: (delta) => { answer += delta; },
  });
  if (!/^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(usage.model ?? "")) {
    throw new Error("The API did not identify the reply as GPT-6.3 Astra. Check OPENAI_BASE_URL.");
  }
  if (answer.trim() !== "ASTRA_OK") throw new Error("The API replied without the expected ASTRA_OK text.");
  return usage;
}

export async function runTool(req: Request, name: string, input: unknown): Promise<string> {
  req.signal.throwIfAborted();
  const tool = req.tools.find((t) => t.name === name);
  if (!tool) return `Error: there is no tool called ${name}`;
  try {
    return await tool.run(input as Record<string, string>);
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }
}

async function askClaude(req: Request): Promise<Usage> {
  const client = new Anthropic();
  const usage = { input: 0, output: 0 };
  const messages: Anthropic.MessageParam[] = [
    ...req.history.flatMap((t): Anthropic.MessageParam[] => [
      { role: "user", content: t.user },
      { role: "assistant", content: t.assistant },
    ]),
    { role: "user", content: req.prompt },
  ];
  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = client.messages.stream(
      {
        model: req.model,
        max_tokens: 128_000, // a ceiling, not a target
        system: req.system,
        messages,
        tools: req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters })),
        cache_control: { type: "ephemeral" },
        ...(req.effort && { output_config: { effort: req.effort } }),
      },
      { signal: req.signal },
    );
    stream.on("text", req.onText);
    const message = await stream.finalMessage();
    const u = message.usage;
    usage.input += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    usage.output += u.output_tokens;
    if (message.stop_reason !== "tool_use") {
      if (message.stop_reason !== "end_turn") throw new Error(`Claude stopped early: ${message.stop_reason}`);
      return usage;
    }
    messages.push({ role: "assistant", content: message.content });
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of message.content) {
      if (block.type !== "tool_use") continue;
      const content = await runTool(req, block.name, block.input);
      results.push({ type: "tool_result", tool_use_id: block.id, content, is_error: content.startsWith("Error:") });
    }
    messages.push({ role: "user", content: results });
    req.onText("\n\n");
  }
  throw new Error(`Stopped after ${MAX_STEPS} steps.`);
}

async function askOpenAI(req: Request): Promise<Usage> {
  const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY?.trim() });
  const usage = { input: 0, output: 0 };
  const input: OpenAI.Responses.ResponseInput = [
    ...req.history.flatMap((t): OpenAI.Responses.ResponseInput => [
      { role: "user", content: t.user },
      { role: "assistant", content: t.assistant },
    ]),
    { role: "user", content: req.prompt },
  ];
  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = await client.responses.create(
      {
        model: req.model,
        instructions: req.system,
        input,
        max_output_tokens: req.maxOutputTokens,
        tools: req.tools.map((t) => ({
          type: "function" as const, name: t.name, description: t.description, parameters: { ...t.parameters }, strict: true,
        })),
        store: false, // Pass encrypted reasoning back with tool results.
        include: ["reasoning.encrypted_content"],
        stream: true,
        ...(req.effort && { reasoning: { effort: req.effort } }),
      },
      { signal: req.signal, maxRetries: req.maxRetries },
    );
    let response: OpenAI.Responses.Response | undefined;
    for await (const event of stream) {
      if (event.type === "response.output_text.delta" || event.type === "response.refusal.delta") req.onText(event.delta);
      else if (event.type === "error") throw new Error(event.message);
      else if (event.type === "response.failed") throw new Error(event.response.error?.message ?? "The request failed.");
      else if (event.type === "response.completed" || event.type === "response.incomplete") response = event.response;
    }
    req.signal.throwIfAborted();
    if (!response) throw new Error("The connection closed before the answer finished.");
    usage.input += response.usage?.input_tokens ?? 0;
    usage.output += response.usage?.output_tokens ?? 0;
    if (response.status === "incomplete") {
      throw new Error(`The model stopped early: ${response.incomplete_details?.reason ?? "unknown reason"}`);
    }
    const calls = response.output.filter((item) => item.type === "function_call");
    if (!calls.length) return { ...usage, model: response.model };
    if (!req.tools.length) throw new Error("The API requested an unexpected tool call.");
    input.push(...(response.output as OpenAI.Responses.ResponseInput));
    for (const call of calls) {
      let args: unknown;
      try { args = JSON.parse(call.arguments); } catch { args = {}; }
      input.push({ type: "function_call_output", call_id: call.call_id, output: await runTool(req, call.name, args) });
    }
    req.onText("\n\n");
  }
  throw new Error(`Stopped after ${MAX_STEPS} steps.`);
}
