# SymonsTik Architecture (`ARCHITECTURE.md`)

**License:** MIT License — Copyright (c) 2026 Symon SAYS LLC d/b/a Symoneural (see `LICENSE`; upstream open-source notices preserved verbatim in `THIRD_PARTY_NOTICES.md`).

SymonsTik is the IDE side of the SyMoNeuRaL stack: an extension for Antigravity IDE and VS Code that counts tokens, then runs prompts on Claude, OpenAI models or the bare-metal Symon engine. It follows the organization rulebook in `AGENTS.md`.

## 1. Where it sits

```text
 Antigravity IDE (either node)
 +---------------------------------------------------------------+
 |  SymonsTik panel (webview)                                    |
 |     |  messages                                               |
 |  Extension host (Node)                                        |
 |     |-- tokenizer: sdks/tiktoken -> dist/tik/tik.wasm         |
 |     |-- Claude:  sdks/anthropic-sdk-typescript --HTTPS--> api.anthropic.com
 |     |-- OpenAI:  sdks/openai-node -------------HTTPS--> api.openai.com
 |     `-- Symon:   sdks/openai-node over a pipe  (zero HTTP, zero TCP)
 +--------|------------------------------------------------------+
          |  child process stdin/stdout   (frontend node: the same, through `ssh symon-msi`)
          v
 Compute node
   symon_model_mgr.py daemon  <- CHAT / SWAP on /tmp/symon-pipes/model-ctl.fifo
   symon-stdio                <- NDJSON on stdin/stdout, when no daemon holds the GPU
   symon_filter.py stdio      <- filter_code over NDJSON
   nvidia-smi                 <- telemetry, through symon_model_mgr.query_vram()
```

## 2. How it follows the rulebook

| Rule | What SymonsTik does |
| :--- | :--- |
| 1.1 Bare metal only | It starts native programs. There is no container or compose file. |
| 1.2 Zero-HTTP local data plane | Every byte to Symon travels over a child process's stdin and stdout, a FIFO, or an SSH stdio pipe. HTTPS is used only for Anthropic and OpenAI, which are outside the firewall. |
| 1.3 Reuse the existing stack | It runs `symon-stdio`, calls `send_fifo_cmd` and `query_vram` from `symon_model_mgr.py`, and runs `symon_filter.py stdio`. It contains no model server and no stand-in for one. Paths, arguments and environment variables match the organization's Antigravity connector plugin. |
| 1.4 Licensing and telemetry | `LICENSE` is the Symon SAYS LLC MIT license and upstream notices are in `THIRD_PARTY_NOTICES.md`. GPU numbers come from `nvidia-smi` or are not shown. |

## 3. Parts

| Path | Role |
| :--- | :--- |
| `src/extension.ts` | The panel: targets, attachments, token meter, context fitting, the "All" fan-out, engine line. |
| `src/inference.ts` | Claude (Messages API, streaming, tools) and OpenAI (Responses API, streaming, tools) through the SDK forks. |
| `src/symon/host.ts` | Engine paths and settings, and starting programs on the engine host, locally or through SSH. |
| `src/symon/stdio.ts` | The `symon-stdio` protocol, exposed as a `fetch` that the OpenAI SDK fork uses in place of the network. |
| `src/symon/runtime.ts` | Symon's two routes, the VRAM guard, idle unload, model swap. |
| `src/symon/engine.ts` | Status probe, model manager commands, `filter_code` search. |
| `src/tik.ts`, `tik/` | The tokenizer: a small Rust crate gives the tiktoken fork's `CoreBPE` a C ABI, and `tik.ts` loads the WebAssembly. |
| `src/edits.ts` | Proposed edits as diffs that the user accepts or rejects. |
| `scripts/build-tik.mjs`, `scripts/gen_encodings.py` | Build the tokenizer and export the fork's encoding and model tables. |
| `scripts/notices.mjs` | Generates `THIRD_PARTY_NOTICES.md` from what is shipped. |

## 4. Symon's two routes

1. **Model manager.** If a daemon holds `/tmp/symon-pipes/model-ctl.fifo` open, a message becomes one `CHAT` command sent with the manager's own `send_fifo_cmd`. The daemon's resident model answers, so nothing is loaded twice. `CHAT` takes messages, `max_tokens` and `temperature` only, so this route has no streaming and no edits. The panel's Swap and Context menus send `SWAP`, `LOAD <model> <ctx>` and `AUTO_VRAM`. Before a context change SymonsTik reads `STATUS` and stops if any job holds a VRAM lease, then reads `LLMFIT` and refuses a size above the manager's `recommended_ctx`.
2. **Own process.** Otherwise SymonsTik starts `symon-stdio -m <gguf> --alias symon -np 1 -c <ctx> -ngl 99 --flash-attn on`, after checking that `SYMON_MIN_FREE_VRAM_MIB` is free. The OpenAI SDK fork builds each chat completion and parses the reply; `src/symon/stdio.ts` carries it as `{"id","op":"chat_completions","body"}` lines.

Four details matter to anyone changing this code:

- **The status probe never writes a command to the FIFO.** All clients share one reply pipe, so a poll there could take another client's answer. The probe reads `nvidia-smi`, the manager's model registry, and the running `symon-stdio`'s arguments from `/proc`.
- **A manager command always runs to its end.** The daemon can't cancel. If the user stops waiting, the client keeps reading until the reply arrives, and the next command waits its turn. Killing the client early would hand that reply to the next command.
- **Stopping a streamed answer ends the `symon-stdio` process.** The engine's only stop signal is shutdown. The model reloads on the next message.
- **Paths are found, not assumed.** With no setting and no environment variable, the probe looks for each program under `/home/google/symoneural-org`, `/home/google/Desktop/Antigravity-Projects` and `/home/google/Desktop/Antigravity-Projects/symoneural-org`, and uses the first that has it. If none has `symon-stdio`, it uses the model manager's own `SYMON_STDIO_BIN`. The engine's library folder is the binary's real folder, with links followed.

## 5. Tokens

`npm run build:tik` compiles `tik/` for `wasm32-unknown-unknown` and runs `scripts/gen_encodings.py`, which imports the fork's `tiktoken_ext/openai_public.py` and `tiktoken/model.py` to export `o200k_base` and the model table into `dist/tik/`. A count is exact only when the fork's table names an encoding for the model. For Claude and Symon the same encoding gives an estimate, so the context fit for Symon keeps 15% in reserve. If the engine still refuses a prompt as too long, its error carries the engine's own count, and SymonsTik cuts the prompt again to match, up to twice.

## 6. What has been run

Checked on 2026-12-31, on a machine with no GPU:

- **Tokenizer:** 87,935 tokens over 14 texts matched reference tiktoken 0.14.0 token for token. `npm test` keeps a smaller set of those vectors.
- **`symon-stdio`:** built for CPU from `SyMonML-PyTorch-Build/engine/cpp/symon_stdio.cpp`, the pinned llama.cpp `b13358` and `symon-arch.patch`, and run with a Qwen3 0.6B GGUF standing in for the 9B model.
- **Model manager and code search:** the real `symon_model_mgr.py` daemon driving that engine, and the real `symon_filter.py` with an index built by its own `index_org`.
- **In VS Code 1.151, with the packaged 0.2.3 `.vsix`,** 43 checks passed. Against those three: the token meter, exact and estimated; Symon streaming; an edit the model proposed, reviewed and applied; a prompt cut to fit; a second cut from the engine's own count; "All"; Stop, reload and unload; the manager route with `CHAT`, `SWAP`, a context change by `LOAD`, a size refused from `LLMFIT`, `AUTO_VRAM`, and a change refused while a job held a VRAM lease; and code search. Against scripted Claude and OpenAI replies, which exercise the two SDK forks without keys: chat and edits; **SymonsTik: Test GPT-6.3 Astra** with a good reply, a rejected key, an exhausted quota with no retry, a reply naming another model and a dropped stream; and the guards that keep the exported key out of a message, an attachment and the open-file chip. GPU numbers in that run came from a stand-in for `nvidia-smi`, so `AUTO_VRAM`'s closed loop was not exercised against real VRAM.
- **Path search:** the engine was found under the second folder layout with no settings, and through the model manager's own path.
- **SSH route:** the Symon runs, outside the editor, through a local stand-in for `ssh` that hands the command to a shell.

Not yet run: the RTX 5070 Ti and its real models, a real SSH hop between the two nodes, Antigravity IDE itself, and live Claude and OpenAI replies.

## 7. Handover notes

- **Astra setup (0.2.2).** Both chat and **SymonsTik: Test GPT-6.3 Astra** use `askOpenAI` in `src/inference.ts`, which passes the extension host's `process.env.OPENAI_API_KEY` directly to the OpenAI client. The command sends one billed streaming request with low effort, a 512-token output limit, no retries, and no editor content, search results, history or tools. It checks the reported model and `ASTRA_OK` reply. For a normal chat, pick `gpt-6.3-astra` in the panel. **All** still compares providers.
- **Verification.** The packaged panel and command were exercised on Node.js 22 and 24 with simulated API replies, including rejected keys, exhausted quota, an incorrect model and a dropped stream. Run `npm test` for the tokenizer and offline key checks. The live check still needs the user's own editor session.
- The test stand-ins (a scripted cloud endpoint, a `nvidia-smi` and an `ssh` for a machine with neither) are kept out of this repository on purpose.
- To give the model manager route streaming and edits, `CHAT` in `symon_model_mgr.py` would need to pass `stream` and `tools` through to `symon-stdio`, and `throughManager` in `src/symon/runtime.ts` would need to read the stream. The own-process route already does both.
- `gpt-6.3-astra` has no entry in the fork's `tiktoken/model.py`, so its count shows as an estimate. Adding one line there changes that.
- Whisper and Triton, asked for earlier, are not part of this extension yet.
- One operations command: `npm run package` builds everything and writes `symonstik.vsix`. `npm run notices` regenerates the third-party notices after a dependency change.
