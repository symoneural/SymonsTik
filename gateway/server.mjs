// Small gateway: your clients -> this server -> OpenAI (GPT-6.3 Astra).
// Only dependency: the official OpenAI SDK (openai/openai-node).
import http from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import OpenAI from "openai";

const {
  OPENAI_API_KEY,
  GATEWAY_KEY,
  MODEL = "gpt-6.3-astra",
  HOST = "127.0.0.1",
  PORT = "4000",
  MAX_OUTPUT_TOKENS = "128000",
  MAX_BODY_MB = "50",
} = process.env;

if (!OPENAI_API_KEY || !GATEWAY_KEY) {
  console.error("Set OPENAI_API_KEY and GATEWAY_KEY first.");
  process.exit(1);
}

const openai = new OpenAI({ apiKey: OPENAI_API_KEY });
const maxOutput = Number(MAX_OUTPUT_TOKENS);
const maxBody = Number(MAX_BODY_MB) * 1024 * 1024;

const sha = (s) => createHash("sha256").update(s).digest();
const authorized = (req) =>
  timingSafeEqual(sha(req.headers.authorization ?? ""), sha(`Bearer ${GATEWAY_KEY}`));

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
const sendError = (res, status, message) => sendJson(res, status, { error: { message } });

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBody) throw Object.assign(new Error("Request too large"), { status: 413 });
    chunks.push(chunk);
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Body must be valid JSON"), { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw Object.assign(new Error("Body must be a JSON object"), { status: 400 });
  return body;
}

const server = http.createServer(async (req, res) => {
  const path = req.url.split("?")[0];
  try {
    if (req.method === "GET" && path === "/health") return sendJson(res, 200, { ok: true });
    if (!authorized(req)) return sendError(res, 401, "Bad or missing gateway key");
    if (req.method === "GET" && path === "/v1/models")
      return sendJson(res, 200, { object: "list", data: [{ id: MODEL, object: "model" }] });
    if (req.method !== "POST" || path !== "/v1/responses")
      return sendError(res, 404, "Use POST /v1/responses");

    const body = await readJson(req);
    body.model = MODEL; // clients can't switch to another model
    body.max_output_tokens = Math.min(Number(body.max_output_tokens) || maxOutput, maxOutput);

    // Stop the upstream request if the client goes away.
    const abort = new AbortController();
    res.on("close", () => abort.abort());

    // Raw response, so JSON and streaming (SSE) both pass straight through.
    const upstream = await openai.responses.create(body, { signal: abort.signal }).asResponse();
    res.writeHead(upstream.status, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-cache",
    });
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (err) {
    if (res.destroyed) return;
    console.error(new Date().toISOString(), err.status ?? 502, err.message);
    if (res.headersSent) return res.destroy();
    sendError(res, err.status ?? 502, err.message);
  }
});

server.listen(Number(PORT), HOST, () =>
  console.log(`Gateway for ${MODEL} on http://${HOST}:${PORT}/v1`),
);
