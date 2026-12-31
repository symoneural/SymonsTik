// Where the Symon engine runs and how to start programs there.
// Defaults and environment variable names follow the organization's connector plugin, so one setup serves both.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

export interface SymonConfig {
  /** SSH alias of the engine host. Undefined when the engine is on this machine. */
  ssh?: string;
  where: string;
  stdioBin: string;
  modelMgr: string;
  filter: string;
  /** Every place each program may be, best first. The status probe picks the first that exists on the engine host. */
  candidates: { stdioBin: string[]; modelMgr: string[]; filter: string[] };
  /** The folder symon-stdio really lives in, with links followed: its shared libraries sit beside it. */
  libDir?: string;
  gguf: string;
  pipeDir: string;
  defaultModel: string;
  ctx: number;
  minFreeVramMib: number;
  maxTokens: number;
  temperature: number;
  idleMinutes: number;
  identity: string;
}

// The organization's checkouts have lived under more than one root. An explicit setting or
// environment variable always wins; without one, the first root that has the file is used.
const ROOTS = ["/home/google/symoneural-org", "/home/google/Desktop/Antigravity-Projects", "/home/google/Desktop/Antigravity-Projects/symoneural-org"];
const STDIO = "SyMonML-PyTorch-Build/engine/cpp/build/bin/symon-stdio";
const MANAGER = "symon-media-suite/symon-pulse/scripts/symon_model_mgr.py";
const FILTER = "symon-media-suite/symon-pulse/symon-filter/symon_filter.py";
const SSH_OPTIONS = ["-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15"];

export function symonConfig(): SymonConfig {
  const settings = vscode.workspace.getConfiguration("symonstik.symon");
  const env = (name: string) => process.env[name]?.trim() ?? "";
  const text = (setting: string, name: string, fallback: string) => settings.get<string>(setting, "").trim() || env(name) || fallback;
  const places = (setting: string, name: string, rel: string) => {
    const chosen = settings.get<string>(setting, "").trim() || env(name);
    return chosen ? [chosen] : ROOTS.map((root) => `${root}/${rel}`);
  };
  const modelMgr = places("modelManager", "SYMON_MODEL_MGR", MANAGER);
  // symon-filter sits beside the model manager's scripts folder, so one custom path locates both.
  const beside = modelMgr.map((m) => path.posix.join(path.posix.dirname(path.posix.dirname(m)), "symon-filter", "symon_filter.py"));
  const filter = places("filterScript", "SYMON_FILTER", FILTER);
  const candidates = {
    stdioBin: places("stdioBin", "SYMON_STDIO_BIN", STDIO),
    modelMgr,
    filter: filter.length === 1 ? filter : [...new Set([...beside, ...filter])],
  };
  const number = (value: number | string, fallback: number) => (Number(value) > 0 ? Number(value) : fallback);

  const target = settings.get<string>("sshTarget", "auto").trim();
  // The frontend node reaches the compute node through its SSH alias, as the organization's connector plugin does.
  const ssh =
    target === "auto" ? (os.hostname().toLowerCase().includes("alien") ? "symon-msi" : undefined)
    : target === "" || target === "local" ? undefined
    : target;
  if (ssh && !/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(ssh)) throw new Error(`"${ssh}" can't be used as an SSH alias.`);

  const ggufDir = text("ggufDir", "SYMON_GGUF_DIR", "/home/google/models/symon-gguf");
  const model = text("model", "SYMON_DEFAULT_GGUF", "symon-qwen3.5-9b-uncensored-cyber-v3-Q8_0.gguf");
  return {
    ssh,
    where: ssh ? `${ssh} (over SSH)` : "this machine",
    stdioBin: candidates.stdioBin[0],
    modelMgr: candidates.modelMgr[0],
    filter: candidates.filter[0],
    candidates,
    gguf: path.posix.join(ggufDir, model),
    pipeDir: env("SYMON_PIPE_DIR") || "/tmp/symon-pipes",
    defaultModel: env("SYMON_DEFAULT_MODEL") || "9b-uncensored",
    ctx: number(settings.get<number>("contextSize", 0) || env("SYMON_CTX_SIZE"), 8192),
    minFreeVramMib: number(env("SYMON_MIN_FREE_VRAM_MIB"), 10500),
    maxTokens: number(settings.get<number>("maxTokens", 0), 1024),
    temperature: settings.get<number>("temperature", 0.6),
    idleMinutes: settings.get<number>("idleUnloadMinutes", 10),
    identity:
      env("SYMON_SYSTEM_PROMPT") ||
      "You are Symon, the local model running on the owner's own GPU over zero-HTTP stdio. Be concise, direct and technical.",
  };
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** Starts a program on the engine host: here, or through SSH when the engine is on the other node. */
export function launch(cfg: Pick<SymonConfig, "ssh">, argv: string[], libDir?: string): ChildProcessWithoutNullStreams {
  // The engine has no use for cloud keys, so they stay out of its environment.
  const { ANTHROPIC_API_KEY: _a, OPENAI_API_KEY: _o, ...env } = process.env;
  if (cfg.ssh) {
    const lib = libDir ? `export LD_LIBRARY_PATH=${quote(libDir)}:"\${LD_LIBRARY_PATH:-}"; ` : "";
    return spawn("ssh", [...SSH_OPTIONS, cfg.ssh, `${lib}exec ${argv.map(quote).join(" ")}`], { env, stdio: "pipe" });
  }
  if (libDir) env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${libDir}:${env.LD_LIBRARY_PATH}` : libDir;
  return spawn(argv[0], argv.slice(1), { env, stdio: "pipe" });
}

export interface RunResult { code: number; out: string; err: string }

/** Runs a program on the engine host to completion. */
export function run(
  cfg: Pick<SymonConfig, "ssh">,
  argv: string[],
  options: { input?: string; timeoutMs: number; signal?: AbortSignal },
): Promise<RunResult> {
  return new Promise((resolve) => {
    let out = "", err = "", done = false;
    const child = launch(cfg, argv);
    const kill = () => child.kill("SIGKILL");
    const timer = setTimeout(() => { err += "\nTimed out."; kill(); }, options.timeoutMs);
    const finish = (code: number) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", kill);
      resolve({ code, out, err: err.trim() });
    };
    options.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.on("data", (d) => { if (out.length < 16_000_000) out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.on("error", (e) => { err += e.message; finish(127); });
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}
