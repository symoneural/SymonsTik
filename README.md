# SymonsTik

SymonsTik is an extension for Antigravity IDE and VS Code. It counts tokens with your tiktoken fork, then runs the prompt on Claude, GPT-6.3 Astra or Symon, your own engine, from a panel beside your code.

## What it does

- **Counts tokens before you send.** The tokenizer is the Rust core of `sdks/tiktoken`, compiled to WebAssembly. The count under the message box covers your message, the attached files and the conversation so far.
- **Runs three kinds of model.** Claude goes through `sdks/anthropic-sdk-typescript` and OpenAI models through `sdks/openai-node`. Symon runs on your own GPU over zero-HTTP stdio, with no HTTP server and no TCP port.
- **Fits prompts to Symon's context.** When a prompt is over Symon's context size, files and search results are cut by tokens and older turns are left out. The panel says what it cut. If the engine still counts more tokens than fit, SymonsTik cuts again from the engine's own count.
- **Compares models.** "All" sends one message to the first ready model of each kind and shows the answers together.
- **Shows the engine.** With Symon selected, the panel shows the loaded model, its context size, and VRAM, temperature, load and power as `nvidia-smi` reports them. If the model manager is running, you can swap its model and change its context size from the panel.
- **Searches your organization's code.** With "Org code search" on, matching code from the `symon-filter` index is sent along with each message.
- **Edits with your approval.** A proposed edit opens as a diff. Nothing changes until you accept it.

## Run GPT-6.3 Astra in Antigravity IDE

1. Use your existing `OPENAI_API_KEY` export. If you keep it in `~/.bashrc`, open a fresh Bash terminal outside the IDE. Check what child processes inherit without printing the key.

   ```bash
   bash -c '[[ -n "$OPENAI_API_KEY" ]]' && echo "Key exported" || echo "Check the export in ~/.bashrc"
   ```

2. Fully quit Antigravity IDE. When the check says **Key exported**, launch the IDE from that same terminal using your IDE launcher, for example `antigravity-ide .` if installed. An integrated terminal can see the key even when the editor started without it.
3. Press **Ctrl+Shift+P**, run **Extensions: Install from VSIX...**, and choose the SymonsTik `.vsix` file. Reload the window if prompted. If you need to build the file, see below.
4. Run **SymonsTik: Test GPT-6.3 Astra** from the Command Palette. This optional check sends a small billed request with a fixed prompt, no files, no chat history and no tools. It checks the streamed reply and model ID. Success shows **GPT-6.3 Astra connected** and the token counts.
5. Open **SymonsTik** in the side bar. Select `gpt-6.3-astra` to send to OpenAI alone. **All** sends to multiple providers. Leave **Org code search** off to exclude search results. Check the file chips before sending. Click the open file's name to leave it out.

If the check fails, **401** means the API rejected the key. For **403** or **404**, check your API project and model access. For **429**, check whether the message indicates a rate limit or exhausted quota. If you use other OpenAI-compatible services, check whether `OPENAI_BASE_URL` overrides the SDK's default endpoint.

The extension reads exported variables from its host process. It never sources your shell profile. Keep keys out of the repo and chat. Claude is optional and uses `ANTHROPIC_API_KEY`. Symon needs no cloud key.

## Build from source

Use Node.js 22 or later, Rust with the WebAssembly target, and `python3`. In an existing checkout, start at the submodule command from the repo root on the branch you want to build.

```bash
git clone https://github.com/symoneural/SymonsTik
cd SymonsTik
git submodule update --init --recursive --depth 1
rustup target add wasm32-unknown-unknown
npm ci
npm run package
```

In the IDE, open the Command Palette, run **Extensions: Install from VSIX...**, and choose `symonstik.vsix`. The SymonsTik icon appears in the side bar.

## Symon

SymonsTik reaches Symon the way your Antigravity connector plugin does, and it reads the same environment variables.

- **On the compute node**, it runs the engine's programs directly.
- **On the frontend node**, it runs them through `ssh symon-msi`. It picks this when the machine's name contains `alien`. The `symonstik.symon.sshTarget` setting overrides the choice.

A message takes one of two routes:

1. **The model manager is running.** SymonsTik sends `CHAT` down `/tmp/symon-pipes/model-ctl.fifo`, so the model is not loaded a second time. The answer arrives whole, and edits are not available on this route. The manager loads models with a 2,048-token context unless told otherwise, so the panel's **Context** menu asks it for a larger one: a fixed size, checked against the manager's own VRAM fit, or **Fit to VRAM**, which runs its `AUTO_VRAM`. A model that a job has leased VRAM from is left alone.
2. **It is not running.** SymonsTik starts `symon-stdio` itself, if enough VRAM is free. Answers stream, and Symon can propose edits. The process is unloaded after 10 idle minutes, or with the **SymonsTik: Unload Symon From the GPU** command.

SymonsTik looks for the engine's programs under `/home/google/symoneural-org`, then under `/home/google/Desktop/Antigravity-Projects`. To point it somewhere else, use Settings under **SymonsTik**, or `SYMON_STDIO_BIN`, `SYMON_MODEL_MGR`, `SYMON_GGUF_DIR`, `SYMON_DEFAULT_GGUF`, `SYMON_CTX_SIZE`, `SYMON_MIN_FREE_VRAM_MIB`, `SYMON_PIPE_DIR` and `SYMON_FILTER`.

## Token counts

| Model | What the count is |
| --- | --- |
| An OpenAI model in the fork's table, such as `gpt-5` | Exact for the text, in that model's encoding |
| An OpenAI model the table doesn't list, such as `gpt-6.3-astra` | An `o200k_base` estimate, marked with ≈ |
| Claude and Symon | An `o200k_base` estimate, marked with ≈ |

The model table is `tiktoken/model.py` in your fork. Add a model there, rebuild, and its count is no longer marked as an estimate. After each answer the panel shows the token counts the model itself reported.

## Change the forks

The extension is compiled straight from three forks, linked as submodules:

| Folder | Fork | Used for |
| --- | --- | --- |
| `sdks/tiktoken` | [symonsaycode/tiktoken](https://github.com/symonsaycode/tiktoken) | The tokenizer and its encoding and model tables |
| `sdks/openai-node` | [symonsaycode/openai-node](https://github.com/symonsaycode/openai-node) | OpenAI models, and Symon's chat protocol over the stdio pipe |
| `sdks/anthropic-sdk-typescript` | [symonsaycode/anthropic-sdk-typescript](https://github.com/symonsaycode/anthropic-sdk-typescript) | Claude |

Edit the code in a fork's folder, run `npm run package`, and install the new `symonstik.vsix`. To save a change, commit and push inside the fork's folder first, then commit the updated `sdks/` pointer here.

`npm test` checks the tokenizer against reference tiktoken and tests API key handling without calling a model.

## Good to know

- Attached files, search results and the conversation go to Anthropic or OpenAI when you pick one of their models, and API use is billed to your key. With Symon, they stay on your machines.
- The panel skips common shell profiles (including `.bashrc`), `.env` files and private keys when attaching the open file. It blocks messages, attachments and search results containing the exact value of either configured API key. Review other secrets yourself.
- A model can edit only files you attached, or create new ones in the workspace. It can't run commands.
- A smaller model may send a whole file back in place of one change. You see that as a diff first, like any edit, and it is refused when the model saw only part of the file.
- Stopping Symon while it streams ends its `symon-stdio` process, because the engine has no other way to cancel. It reloads on the next message. The model manager can't cancel at all, so a stopped message finishes in the background before the next one is sent.
- This is a separate panel. It doesn't change the IDE's own model picker.

See [ARCHITECTURE.md](ARCHITECTURE.md) for how the parts fit together and what has been tested. Licenses are in [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
