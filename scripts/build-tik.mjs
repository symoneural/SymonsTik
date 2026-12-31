// Builds the tokenizer from the tiktoken fork: Rust core -> WebAssembly, plus the encoding tables.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "tik");
const encodings = process.argv.slice(2);

function run(command, args, hint, env = process.env) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", env });
  if (result.error?.code === "ENOENT") {
    console.error(`\n${command} was not found. ${hint}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\n${command} failed. ${hint}`);
    process.exit(result.status ?? 1);
  }
}

// Keep this machine's folder names out of the binary. Builds from two folders still differ in
// function order, because cargo derives symbol names from where a path dependency sits.
const flags = process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(/\s+/).filter(Boolean) ?? [];
const cargoHome = process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo");
flags.push(`--remap-path-prefix=${root}=.`, `--remap-path-prefix=${cargoHome}=cargo`);

mkdirSync(out, { recursive: true });
run(
  "cargo",
  ["build", "--release", "--target", "wasm32-unknown-unknown", "--manifest-path", "tik/Cargo.toml"],
  "The tokenizer needs Rust with the WebAssembly target: rustup target add wasm32-unknown-unknown",
  { ...process.env, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
);
copyFileSync(
  path.join(root, "tik", "target", "wasm32-unknown-unknown", "release", "symonstik_tik.wasm"),
  path.join(out, "tik.wasm"),
);
run(
  "python3",
  ["scripts/gen_encodings.py", out, ...encodings],
  "The encoding tables are read from sdks/tiktoken with python3. The first run downloads them.",
);
console.log(`Tokenizer built in ${path.relative(root, out)}`);
