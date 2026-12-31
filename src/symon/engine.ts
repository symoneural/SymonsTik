// Status, control and code search for the Symon engine, all over pipes and never over HTTP.
// Each call runs the owner's own scripts on the engine host: symon_model_mgr.py and symon_filter.py.
import { run, type SymonConfig } from "./host";

export interface Vram { usedMib: number; freeMib: number; totalMib: number; tempC: number; utilPct: number; powerW: number }
export interface EngineModel { key: string; label: string; gguf: string; ctx: number }
export interface EngineStatus {
  reachable: boolean;
  error?: string;
  /** The model manager daemon is holding its control FIFO open. */
  managerActive: boolean;
  binaryOk: boolean;
  modelOk: boolean;
  filterOk: boolean;
  /** The symon-stdio process that is running now, read from its arguments. */
  resident?: { model: string; ctx: number };
  models: EngineModel[];
  /** Only set when nvidia-smi answered. Nothing here is ever estimated. */
  vram?: Vram;
  /** Where the probe found each program on the engine host. */
  paths?: { stdioBin: string; modelMgr: string; filter: string; libDir: string };
}

// Reads state without sending anything down the control FIFO. Its one reply pipe is shared by
// every client, so a status poll there could take another client's answer.
const PROBE = `
import errno, json, os, subprocess, sys
gguf, pipe_dir = sys.argv[3:5]
def first(raw):
    places = json.loads(raw)
    return next((p for p in places if os.path.isfile(p)), places[0])
mgr, stdio_bin, flt = first(sys.argv[1]), first(sys.argv[2]), first(sys.argv[5])
out = {"binary_ok": os.path.isfile(stdio_bin), "model_ok": os.path.isfile(gguf), "filter_ok": os.path.isfile(flt),
       "manager_active": False, "models": []}
try:
    # Opens for writing only while a reader, the daemon, holds the other end.
    os.close(os.open(os.path.join(pipe_dir, "model-ctl.fifo"), os.O_WRONLY | os.O_NONBLOCK))
    out["manager_active"] = os.path.exists(os.path.join(pipe_dir, "model-ctl.reply"))
except OSError:
    pass
try:
    sys.path.insert(0, os.path.dirname(mgr))
    import symon_model_mgr as m
    out["vram"] = m.query_vram()
    out["models"] = [{"key": k, "label": e.label, "gguf": e.gguf, "ctx": e.ctx_size} for k, e in m.MODEL_REGISTRY.items()]
    # The manager knows where it starts the engine from. Use that when none of our own places has it.
    own = str(getattr(m, "SYMON_STDIO_BIN", ""))
    if not out["binary_ok"] and os.path.isfile(own):
        stdio_bin, out["binary_ok"] = own, True
except Exception:
    try:
        cols = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used,memory.free,memory.total,temperature.gpu,utilization.gpu,power.draw",
                                        "--format=csv,noheader,nounits"], text=True, timeout=3).splitlines()[0].split(",")
        used, free, total, temp, util, power = [float(c) for c in cols[:6]]
        out["vram"] = {"used_mib": used, "free_mib": free, "total_mib": total, "temp_c": temp, "util_pct": util, "power_draw_w": power}
    except Exception as exc:
        out["vram"] = {"error": str(exc)}
for pid in filter(str.isdigit, os.listdir("/proc")):
    try:
        with open("/proc/%s/cmdline" % pid, "rb") as f:
            argv = [a.decode("utf-8", "replace") for a in f.read().split(b"\\0")]
    except OSError:
        continue
    if os.path.basename(argv[0]) == "symon-stdio":
        out["resident"] = {"model": os.path.basename(argv[argv.index("-m") + 1]) if "-m" in argv[:-1] else "",
                           "ctx": int(argv[argv.index("-c") + 1]) if "-c" in argv[:-1] and argv[argv.index("-c") + 1].isdigit() else 0}
        break
out["paths"] = {"mgr": mgr, "stdio_bin": stdio_bin, "filter": flt, "lib_dir": os.path.dirname(os.path.realpath(stdio_bin))}
print(json.dumps(out))
`;

// Sends one command through the model manager's own client function.
const FIFO = `
import json, os, sys
mgr, pipe_dir, timeout = sys.argv[1], sys.argv[2], float(sys.argv[3])
os.environ["SYMON_PIPE_DIR"] = pipe_dir
sys.path.insert(0, os.path.dirname(mgr))
import symon_model_mgr as m
try:
    print(json.dumps(m.send_fifo_cmd(sys.stdin.read().strip(), timeout=timeout)))
except Exception as exc:
    print(json.dumps({"ok": False, "error": "%s: %s" % (type(exc).__name__, exc)}))
`;

function lastJson(text: string): any {
  const line = text.trim().split("\n").pop() ?? "";
  try { return JSON.parse(line); } catch { return undefined; }
}

export async function probe(cfg: SymonConfig, signal?: AbortSignal): Promise<EngineStatus> {
  const none = { managerActive: false, binaryOk: false, modelOk: false, filterOk: false, models: [] };
  const { candidates } = cfg;
  const args = ["python3", "-c", PROBE, JSON.stringify(candidates.modelMgr), JSON.stringify(candidates.stdioBin), cfg.gguf, cfg.pipeDir, JSON.stringify(candidates.filter)];
  const result = await run(cfg, args, { timeoutMs: 15_000, signal });
  const data = result.code === 0 ? lastJson(result.out) : undefined;
  if (!data) return { reachable: false, error: result.err.split("\n").pop() || `exit ${result.code}`, ...none };
  const v = data.vram ?? {};
  return {
    reachable: true,
    managerActive: data.manager_active === true,
    binaryOk: data.binary_ok === true,
    modelOk: data.model_ok === true,
    filterOk: data.filter_ok === true,
    resident: data.resident?.model ? { model: String(data.resident.model), ctx: Number(data.resident.ctx) || 0 } : undefined,
    models: Array.isArray(data.models) ? data.models : [],
    paths: data.paths
      ? { stdioBin: String(data.paths.stdio_bin), modelMgr: String(data.paths.mgr), filter: String(data.paths.filter), libDir: String(data.paths.lib_dir) }
      : undefined,
    vram: !v.error && Number(v.total_mib) > 0
      ? { usedMib: Number(v.used_mib), freeMib: Number(v.free_mib), totalMib: Number(v.total_mib), tempC: Number(v.temp_c), utilPct: Number(v.util_pct), powerW: Number(v.power_draw_w) }
      : undefined,
  };
}

/** Sends one command to the model manager daemon and returns its reply. */
export async function managerCommand(cfg: SymonConfig, command: string, timeoutSec: number): Promise<any> {
  const args = ["python3", "-c", FIFO, cfg.modelMgr, cfg.pipeDir, String(timeoutSec)];
  const result = await run(cfg, args, { input: command, timeoutMs: (timeoutSec + 10) * 1000 });
  const reply = lastJson(result.out);
  if (!reply) throw new Error(`The model manager didn't answer: ${result.err.split("\n").pop() || `exit ${result.code}`}`);
  const verb = command.split(" ", 1)[0].toUpperCase();
  if (reply.ok && reply.action && reply.action !== verb) {
    // One reply pipe serves every client, so two commands at once can cross.
    throw new Error(`The model manager was busy with another client (got a ${reply.action} reply to ${verb}). Try again.`);
  }
  if (!reply.ok) throw new Error(String(reply.error ?? "The model manager refused the command."));
  return reply;
}

export interface CodeMatch { repo: string; rel_path: string; line_start: number; line_end: number }

/** Searches the organization code index with symon-filter's filter_code pipeline. */
export async function codeSearch(
  cfg: SymonConfig, query: string, maxChars: number, signal?: AbortSignal,
): Promise<{ context: string; matches: CodeMatch[] }> {
  const request = { id: "1", op: "filter_code", query, top_k: 5, max_context_chars: maxChars };
  const input = `${JSON.stringify(request)}\n${JSON.stringify({ id: "2", op: "shutdown" })}\n`;
  const result = await run(cfg, ["python3", cfg.filter, "stdio"], { input, timeoutMs: 30_000, signal });
  signal?.throwIfAborted();
  let reply: any;
  try { reply = JSON.parse(result.out.split("\n")[0]); } catch { /* reported below */ }
  if (!reply?.ok) throw new Error(`Code search failed: ${reply?.error ?? (result.err.split("\n").pop() || `exit ${result.code}`)}`);
  return { context: String(reply.context_prompt ?? ""), matches: Array.isArray(reply.matches) ? reply.matches : [] };
}
