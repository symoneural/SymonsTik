const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const log = $("log");
let answer = null, raw = "", models = [], frame = 0;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function add(node) {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.append(node);
  if (atEnd) log.scrollTop = log.scrollHeight;
}
// Code fences become blocks. Everything is set as text, so model output can't inject HTML.
function render() {
  frame = 0;
  if (!answer) return;
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const parts = [];
  let code = null, buf = [];
  const flush = () => {
    const text = buf.join("\n");
    if (code !== null) { const p = el("pre"); p.append(el("code", "", text)); parts.push(p); }
    else if (text.trim()) parts.push(el("div", "text", text.replace(/^\n+|\n+$/g, "").replace(/\n{3,}/g, "\n\n")));
    buf = [];
  };
  for (const line of raw.split("\n")) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (code === null && fence) { flush(); code = fence; }
    else if (code !== null && fence && fence[0] === code[0] && fence.length >= code.length && line.trim() === fence) { flush(); code = null; }
    else buf.push(line);
  }
  flush();
  answer.replaceChildren(...parts);
  if (atEnd) log.scrollTop = log.scrollHeight;
}
function chip(text, title, off, onclick) {
  const b = el("button", "chip" + (off ? " off" : ""), text);
  b.type = "button"; b.title = title; b.onclick = onclick;
  return b;
}
function pickNote() {
  const m = models[$("model").value];
  $("note").textContent = m && !m.ready ? `${m.key} isn't set. Add it to your shell profile, then quit and reopen the editor.` : "";
}

const handle = {
  state(m) {
    const now = models[$("model").value]?.id ?? vscode.getState()?.model;
    models = m.models;
    $("model").replaceChildren(...models.map((x, i) => new Option(x.id + (x.ready ? "" : " (no key)"), i)));
    const keep = models.findIndex((x) => x.id === now), ready = models.findIndex((x) => x.ready);
    $("model").value = keep >= 0 ? keep : Math.max(ready, 0);
    pickNote();
    $("send").hidden = m.running; $("stop").hidden = !m.running;
    const chips = m.files.map((f) => chip(f + "  ×", "Remove " + f, false, () => vscode.postMessage({ type: "detach", label: f })));
    if (m.open && !m.files.includes(m.open)) {
      chips.unshift(chip(m.open, m.useOpen ? "The open file is sent. Click to leave it out." : "The open file isn't sent. Click to include it.",
        !m.useOpen, () => vscode.postMessage({ type: "toggleOpen" })));
    }
    chips.push(chip("+ File", "Attach files", false, () => vscode.postMessage({ type: "attach" })));
    $("files").replaceChildren(...chips);
  },
  user(m) { add(el("div", "user", m.text)); log.scrollTop = log.scrollHeight; },
  start(m) { add(el("div", "model", m.model)); raw = ""; answer = el("div"); add(answer); },
  delta(m) { raw += m.text; frame ||= requestAnimationFrame(render); },
  propose(m) { $("file").textContent = m.file; $("reason").textContent = m.reason; $("why").value = ""; $("ask").hidden = false; },
  decided(m) { $("ask").hidden = true; raw += `\n\n${m.ok ? "Edited" : "Rejected edit to"} ${m.file}\n\n`; frame ||= requestAnimationFrame(render); },
  end(m) { if (!answer) return; cancelAnimationFrame(frame); render(); add(el("div", "note" + (m.error ? " error" : ""), m.note)); answer = null; },
  clear() { log.replaceChildren(); answer = null; },
};
addEventListener("message", (e) => handle[e.data.type]?.(e.data));

$("form").onsubmit = (e) => {
  e.preventDefault();
  const text = $("prompt").value.trim(), m = models[$("model").value];
  if (!text || !m || $("send").hidden) return;
  if (!m.ready) return pickNote();
  vscode.postMessage({ type: "send", text, provider: m.provider, model: m.id, effort: $("effort").value });
  $("prompt").value = "";
};
$("prompt").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("form").requestSubmit(); }
};
$("model").onchange = () => { vscode.setState({ model: models[$("model").value]?.id }); pickNote(); };
$("stop").onclick = () => vscode.postMessage({ type: "stop" });
$("yes").onclick = () => vscode.postMessage({ type: "decide", ok: true });
$("no").onclick = () => vscode.postMessage({ type: "decide", ok: false, why: $("why").value });
vscode.postMessage({ type: "ready" });
