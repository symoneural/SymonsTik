// The tokenizer: the tiktoken fork's Rust core compiled to WebAssembly.
// tik/ holds the wrapper crate, and scripts/build-tik.mjs builds it into dist/tik.
import { readFile } from "node:fs/promises";
import * as path from "node:path";

interface EncodingSpec {
  file: string;
  pat_str: string;
  special_tokens: Record<string, number>;
  tokens: number;
}
interface Meta {
  fork_commit: string;
  encodings: Record<string, EncodingSpec>;
  model_to_encoding: Record<string, string>;
  model_prefix_to_encoding: Record<string, string>;
}
interface Wasm {
  memory: WebAssembly.Memory;
  tik_alloc(len: number): number;
  tik_free(ptr: number, len: number): void;
  tik_new(ranks: number, ranksLen: number, specials: number, specialsLen: number, pat: number, patLen: number): number;
  tik_count(handle: number, text: number, len: number): number;
  tik_encode(handle: number, text: number, len: number): number;
  tik_decode(handle: number, tokens: number, len: number): number;
  tik_result_ptr(): number;
  tik_result_len(): number;
}

const FAILED = 0xffffffff;
const utf8 = new TextEncoder();

export const DEFAULT_ENCODING = "o200k_base";

export class Tik {
  private readonly handles = new Map<string, Promise<number>>();

  private constructor(
    private readonly dir: string,
    private readonly wasm: Wasm,
    readonly meta: Meta,
  ) {}

  static async load(dir: string): Promise<Tik> {
    const [bytes, meta] = await Promise.all([
      readFile(path.join(dir, "tik.wasm")),
      readFile(path.join(dir, "encodings.json"), "utf8"),
    ]);
    const { instance } = await WebAssembly.instantiate(bytes, {});
    return new Tik(dir, instance.exports as unknown as Wasm, JSON.parse(meta) as Meta);
  }

  /** The encoding the fork's model table names for a model, by the same rule as tiktoken's encoding_name_for_model. */
  encodingForModel(model: string): string | undefined {
    const exact = this.meta.model_to_encoding[model];
    if (exact) return exact;
    for (const [prefix, name] of Object.entries(this.meta.model_prefix_to_encoding)) {
      if (model.startsWith(prefix)) return name;
    }
    return undefined;
  }

  has(encoding: string): boolean {
    return encoding in this.meta.encodings;
  }

  async count(text: string, encoding = DEFAULT_ENCODING): Promise<number> {
    if (!text) return 0;
    const handle = await this.handle(encoding);
    return this.call(text, (ptr, len) => this.wasm.tik_count(handle, ptr, len));
  }

  async encode(text: string, encoding = DEFAULT_ENCODING): Promise<Uint32Array> {
    if (!text) return new Uint32Array(0);
    const handle = await this.handle(encoding);
    this.call(text, (ptr, len) => this.wasm.tik_encode(handle, ptr, len));
    const raw = this.result();
    return new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  }

  async decode(tokens: Uint32Array, encoding = DEFAULT_ENCODING): Promise<string> {
    if (!tokens.length) return "";
    const handle = await this.handle(encoding);
    const [ptr, len] = this.put(new Uint8Array(tokens.buffer, tokens.byteOffset, tokens.byteLength));
    const size = this.wasm.tik_decode(handle, ptr, len) >>> 0;
    this.wasm.tik_free(ptr, len);
    if (size === FAILED) throw this.error();
    // A token boundary can fall inside a character, so drop the broken ends.
    return new TextDecoder().decode(this.result()).replace(/^\uFFFD+|\uFFFD+$/g, "");
  }

  /** Cuts a text down to at most `max` tokens, keeping its start and its end. */
  async clip(text: string, max: number, encoding = DEFAULT_ENCODING): Promise<{ text: string; tokens: number; clipped: boolean }> {
    const tokens = await this.encode(text, encoding);
    if (tokens.length <= max) return { text, tokens: tokens.length, clipped: false };
    // Joining the pieces can change how their edges tokenize, so shrink until the result fits.
    for (let room = Math.max(max - 20, 2); ; room = Math.max(room - 8, 2)) {
      const head = Math.ceil(room * 0.6);
      const tail = room - head;
      const parts = await Promise.all([
        this.decode(tokens.subarray(0, head), encoding),
        this.decode(tokens.subarray(tokens.length - tail), encoding),
      ]);
      const skipped = (tokens.length - head - tail).toLocaleString("en");
      const clipped = `${parts[0]}\n[... ${skipped} tokens left out to fit the context window ...]\n${parts[1]}`;
      const size = await this.count(clipped, encoding);
      if (size <= max || room === 2) return { text: clipped, tokens: size, clipped: true };
    }
  }

  private handle(name: string): Promise<number> {
    let handle = this.handles.get(name);
    if (!handle) {
      handle = this.create(name);
      this.handles.set(name, handle);
      handle.catch(() => this.handles.delete(name));
    }
    return handle;
  }

  private async create(name: string): Promise<number> {
    const spec = this.meta.encodings[name];
    if (!spec) throw new Error(`The ${name} encoding isn't in this build. Add it to the build:tik script.`);
    const ranks = await readFile(path.join(this.dir, spec.file));
    const specials = Buffer.concat(
      Object.entries(spec.special_tokens).map(([token, rank]) => {
        const bytes = utf8.encode(token);
        const header = Buffer.alloc(8);
        header.writeUInt32LE(rank, 0);
        header.writeUInt32LE(bytes.length, 4);
        return Buffer.concat([header, bytes]);
      }),
    );
    const args = [this.put(ranks), this.put(specials), this.put(utf8.encode(spec.pat_str))];
    const handle = this.wasm.tik_new(args[0][0], args[0][1], args[1][0], args[1][1], args[2][0], args[2][1]) >>> 0;
    for (const [ptr, len] of args) this.wasm.tik_free(ptr, len);
    if (handle === FAILED) throw this.error();
    return handle;
  }

  private call(text: string, fn: (ptr: number, len: number) => number): number {
    const [ptr, len] = this.put(utf8.encode(text));
    const value = fn(ptr, len) >>> 0;
    this.wasm.tik_free(ptr, len);
    if (value === FAILED) throw this.error();
    return value;
  }

  private put(data: Uint8Array): [number, number] {
    const ptr = this.wasm.tik_alloc(data.length);
    new Uint8Array(this.wasm.memory.buffer, ptr, data.length).set(data);
    return [ptr, data.length];
  }

  /** A copy of the result buffer. The memory can move on the next call, so never keep a view. */
  private result(): Uint8Array {
    return new Uint8Array(this.wasm.memory.buffer, this.wasm.tik_result_ptr(), this.wasm.tik_result_len()).slice();
  }

  private error(): Error {
    return new Error(`Tokenizer: ${new TextDecoder().decode(this.result())}`);
  }
}
