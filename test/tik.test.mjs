// Run with `npm test` after `npm run build:tik`.
// The vectors were produced by reference tiktoken 0.14.0 (Python), encoding o200k_base.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Tik } from "../dist/test/tik.mjs";

const vectors = JSON.parse(readFileSync(new URL("./o200k_base.vectors.json", import.meta.url), "utf8"));
const tik = await Tik.load(fileURLToPath(new URL("../dist/tik", import.meta.url)));

test("encodes exactly like reference tiktoken", async () => {
  for (const { text, tokens } of vectors) {
    assert.deepEqual(Array.from(await tik.encode(text)), tokens, text);
    assert.equal(await tik.count(text), tokens.length, text);
  }
});

test("decodes back to the same text", async () => {
  for (const { text, tokens } of vectors) assert.equal(await tik.decode(Uint32Array.from(tokens)), text);
});

test("clip stays within the limit and keeps both ends", async () => {
  const text = `START ${"middle words ".repeat(4000)} END`;
  for (const max of [50, 500, 3000]) {
    const out = await tik.clip(text, max);
    assert.ok(out.clipped);
    assert.ok(out.tokens <= max, `${out.tokens} > ${max}`);
    assert.equal(await tik.count(out.text), out.tokens);
    assert.ok(out.text.startsWith("START") && out.text.endsWith("END"));
  }
  assert.deepEqual(await tik.clip("short", 50), { text: "short", tokens: 1, clipped: false });
});

test("model names map to encodings by the fork's own table", () => {
  assert.equal(tik.encodingForModel("gpt-5"), "o200k_base");
  assert.equal(tik.encodingForModel("gpt-5.6-terra"), "o200k_base");
  assert.equal(tik.encodingForModel("gpt-4"), "cl100k_base");
  assert.equal(tik.encodingForModel("claude-opus-5-6"), undefined);
  assert.ok(tik.has("o200k_base"));
});

test("an encoding that isn't bundled says so", async () => {
  await assert.rejects(tik.count("x", "cl100k_base"), /isn't in this build/);
});
