const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const log = $("log");
const streams = new Map();
let targets = [];
let countTimer = 0;
let targetsKey = "", swapKey = "";

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 40;
function add(node) {
  const stick = atEnd();
  log.append(node);
  if (stick) log.scrollTop = log.scrollHeight;
}
// Code fences become blocks. Everything is set as text, so model output can't inject HTML.
function draw(s) {
  s.frame = 0;
  const stick = atEnd();
  const parts = [];
  let code = null, buf = [];
  const flush = () => {
    const text = buf.join("\n");
    if (code !== null) { const p = el("pre"); p.append(el("code", "", text)); parts.push(p); }
    else if (text.trim()) parts.push(el("div", "text", text.replace(/^\n+|\n+$/g, "").replace(/\n{3,}/g, "\n\n")));
    buf = [];
  };
  for (const line of s.raw.split("\n")) {
    const fence = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (code === null && fence) { flush(); code = fence; }
    else if (code !== null && fence && fence[0] === code[0] && fence.length >= code.length && line.trim() === fence) { flush(); code = null; }
    else buf.push(line);
  }
  flush();
  s.box.replaceChildren(...parts);
  if (stick) log.scrollTop = log.scrollHeight;
}
const schedule = (s) => { s.frame ||= requestAnimationFrame(() => draw(s)); };
function chip(text, title, off, onclick) {
  const b = el("button", "chip" + (off ? " off" : ""), text);
  b.type = "button"; b.title = title; b.onclick = onclick;
  return b;
}
const current = () => targets.find((t) => t.id === $("model").value);
function showNote() {
  const t = current();
  $("note").textContent = t && !t.ready ? t.note : "";
  $("effort").disabled = !t || t.provider === "symon";
}
function pick() {
  vscode.setState({ target: $("model").value });
  showNote();
  vscode.postMessage({ type: "pick", target: $("model").value, text: $("prompt").value });
}

const handle = {
  state(m) {
    const before = $("model").value || vscode.getState()?.target;
    targets = m.targets;
    // Rebuild the list only when it changed, so a status refresh never closes an open menu.
    const key = JSON.stringify(targets.map((t) => [t.id, t.label, t.ready]));
    if (key !== targetsKey) {
      targetsKey = key;
      const groups = new Map();
      for (const t of targets) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
      $("model").replaceChildren(...[...groups].map(([name, list]) => {
        const group = document.createElement("optgroup");
        group.label = name;
        group.append(...list.map((t) => new Option(t.label + (t.ready ? "" : " (not ready)"), t.id)));
        return group;
      }));
      const keep = targets.find((t) => t.id === before) ?? targets.find((t) => t.ready && t.id !== "all") ?? targets[0];
      if (keep) $("model").value = keep.id;
    }
    if ($("model").value !== m.picked) pick(); else showNote();

    $("send").hidden = m.running; $("stop").hidden = !m.running;
    $("send").disabled = m.managing;
    $("engine").hidden = !m.engine;
    if (m.engine) {
      $("engineText").textContent = m.engine.text;
      $("swap").hidden = $("ctx").hidden = !m.engine.models.length;
      $("swap").disabled = $("ctx").disabled = m.running || m.managing;
      const models = JSON.stringify(m.engine.models);
      if (models !== swapKey) {
        swapKey = models;
        $("swap").replaceChildren(new Option("Swap model", ""), ...m.engine.models.map((x) => new Option(x.label, x.key)));
      }
    }
    const chips = m.files.map((f) => chip(f + "  ×", "Remove " + f, false, () => vscode.postMessage({ type: "detach", label: f })));
    if (m.open && !m.files.includes(m.open)) {
      chips.unshift(chip(m.open, m.useOpen ? "The open file is sent. Click to leave it out." : "The open file isn't sent. Click to include it.",
        !m.useOpen, () => vscode.postMessage({ type: "toggleOpen" })));
    }
    chips.push(chip("+ File", "Attach files", false, () => vscode.postMessage({ type: "attach" })));
    if (m.org.available) {
      chips.push(chip("Org code search", m.org.on
        ? "On: matching code from your organization index is sent with each message. Click to turn off."
        : "Off. Click to send matching code from your organization index with each message.",
        !m.org.on, () => vscode.postMessage({ type: "toggleOrg" })));
    }
    $("files").replaceChildren(...chips);
  },
  tokens(m) { $("meter").textContent = m.text; $("meter").classList.toggle("over", Boolean(m.over)); },
  user(m) { add(el("div", "user", m.text)); log.scrollTop = log.scrollHeight; },
  info(m) { add(el("div", "info" + (m.error ? " error" : ""), m.text)); },
  start(m) {
    const s = { raw: "", frame: 0, box: el("div") };
    streams.set(m.id, s);
    add(el("div", "model", m.label));
    add(s.box);
    s.wait = el("div", "info", "Working");
    add(s.wait);
  },
  delta(m) { const s = streams.get(m.id); if (!s) return; s.wait?.remove(); s.wait = null; s.raw += m.text; schedule(s); },
  propose(m) { $("file").textContent = m.file; $("reason").textContent = m.reason; $("why").value = ""; $("ask").hidden = false; },
  decided(m) {
    $("ask").hidden = true;
    const s = streams.get(m.id);
    if (!s) return;
    s.raw += `\n\n${m.ok ? "Edited" : "Rejected edit to"} ${m.file}\n\n`;
    schedule(s);
  },
  end(m) {
    const s = streams.get(m.id);
    if (!s) return;
    cancelAnimationFrame(s.frame);
    s.wait?.remove();
    draw(s);
    const note = el("div", "note" + (m.error ? " error" : ""), m.note);
    s.box.after(note);
    streams.delete(m.id);
  },
  clear() { log.replaceChildren(); streams.clear(); },
};
addEventListener("message", (e) => handle[e.data.type]?.(e.data));

$("form").onsubmit = (e) => {
  e.preventDefault();
  const text = $("prompt").value.trim(), t = current();
  if (!text || !t || $("send").hidden || $("send").disabled) return;
  if (!t.ready) return showNote();
  vscode.postMessage({ type: "send", text, effort: $("effort").value });
  $("prompt").value = "";
};
$("prompt").onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("form").requestSubmit(); }
};
$("prompt").oninput = () => {
  clearTimeout(countTimer);
  countTimer = setTimeout(() => vscode.postMessage({ type: "count", text: $("prompt").value }), 200);
};
$("model").onchange = pick;
$("swap").onchange = () => {
  if ($("swap").value) vscode.postMessage({ type: "swap", key: $("swap").value });
  $("swap").value = "";
};
$("ctx").onchange = () => {
  if ($("ctx").value) vscode.postMessage({ type: "context", value: $("ctx").value });
  $("ctx").value = "";
};
$("refresh").onclick = () => vscode.postMessage({ type: "refreshEngine" });
$("stop").onclick = () => vscode.postMessage({ type: "stop" });
$("yes").onclick = () => vscode.postMessage({ type: "decide", ok: true });
$("no").onclick = () => vscode.postMessage({ type: "decide", ok: false, why: $("why").value });
vscode.postMessage({ type: "ready" });
