// Run with npm test. No network requests or real API keys are needed.
import assert from "node:assert/strict";
import { test } from "node:test";
import inference from "../dist/test/inference.cjs";

const { containsKey, errorText, hasKey, testAstra } = inference;

test("Astra stops before creating a client when the key is absent or blank", async () => {
  delete process.env.OPENAI_API_KEY;
  assert.equal(hasKey("openai"), false);
  process.env.OPENAI_API_KEY = "   ";
  assert.equal(hasKey("openai"), false);
  await assert.rejects(testAstra(new AbortController().signal), /OPENAI_API_KEY.*exported/);
});

test("Astra authenticates each request with the current OPENAI_API_KEY", async (t) => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("OPENAI_")) delete env[name];
  t.mock.property(process, "env", env);
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    calls.push({ auth: new Headers(options.headers).get("authorization"), body: options.body });
    // Stop at the request boundary. No network, retries or model output.
    return Response.json({ error: { message: "Offline test" } }, { status: 401 });
  });
  for (const key of ["example-first", "example-second"]) {
    process.env.OPENAI_API_KEY = `  ${key}  `;
    await assert.rejects(testAstra(new AbortController().signal), { status: 401 });
    assert.equal(calls.length, 1);
    const { auth, body } = calls.pop();
    assert.equal(auth, `Bearer ${key}`);
    assert.equal(JSON.parse(body).model, "gpt-6.3-astra");
    assert.ok(!body.includes(key));
  }
});

test("key names are safe to discuss but either exported value blocks a prompt", () => {
  process.env.OPENAI_API_KEY = "  example-openai-credential  ";
  process.env.ANTHROPIC_API_KEY = "example-anthropic-credential";
  assert.equal(hasKey("openai"), true);
  assert.equal(containsKey("How do I export OPENAI_API_KEY?"), false);
  assert.equal(containsKey("export OPENAI_API_KEY='example-openai-credential'"), true);
  assert.equal(containsKey("file containing example-anthropic-credential"), true);
});

test("an API error cannot echo the configured credential into the panel", () => {
  process.env.OPENAI_API_KEY = "example-openai-credential";
  const e = new Error("Rejected example-openai-credential");
  assert.doesNotMatch(errorText(e, "openai"), /example-openai-credential/);
  assert.equal(errorText(new Error("Connection closed"), "openai"), "Connection closed");
});
