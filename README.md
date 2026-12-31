# SymonsTik

A local front end for an agent that fixes Yocto builds. Give it a recipe. It runs BitBake, reads the failure log, proposes a fix, and rebuilds. You approve each edit on the page.

| Part | What it does here |
| --- | --- |
| [anthropic-sdk-python](https://github.com/anthropics/anthropic-sdk-python) | Runs the agent on Claude |
| [openai-agents-python](https://github.com/openai/openai-agents-python) | Runs the same agent on GPT-6.3 Astra |
| [tiktoken](https://github.com/openai/tiktoken) | Counts tokens and trims long logs before they are sent |
| [whisper](https://github.com/openai/whisper) | Turns voice notes into text, on your machine |
| [triton](https://github.com/triton-lang/triton) | GPU kernel for Whisper's log-mel step |
| [openai-node](https://github.com/openai/openai-node) | Optional gateway for sharing one OpenAI key |

## Install

Needs Linux, Python 3.10 or later, and a Yocto build that already runs.

```bash
git clone https://github.com/symoneural/SymonsTik
python3 -m venv ~/symonstik-venv
~/symonstik-venv/bin/pip install './SymonsTik[voice]'   # leave out [voice] to skip Whisper and Triton
```

Voice also needs `ffmpeg`.

## Run

Don't activate the virtual environment. BitBake should keep using your system Python.

```bash
source oe-init-build-env
export ANTHROPIC_API_KEY=...   # for Claude
export OPENAI_API_KEY=...      # for Astra
~/symonstik-venv/bin/symonstik --layer ../meta-yours   # repeat --layer for more
```

Open the link it prints. If the build machine is remote, forward the port first, then open the same link on your computer:

```bash
ssh -L 4100:127.0.0.1:4100 you@build-machine
```

| Option | Meaning |
| --- | --- |
| `--layer PATH` | A layer the agent may edit. Required, must be in `bblayers.conf`, and can be repeated. |
| `--auto` | Apply edits without asking. Each `--layer` must be in git with nothing uncommitted. |
| `--max-turns N` | Safety stop. Default 200. |
| `--port N` | Default 4100. |

| Variable | Default |
| --- | --- |
| `CLAUDE_MODEL` | `claude-opus-5-6` |
| `ASTRA_MODEL` | `gpt-6.3-astra` |
| `WHISPER_MODEL` | `turbo` on a GPU, `base` on a CPU |
| `BUILD_TIMEOUT_MIN` | `240` |
| `GATEWAY_KEY`, `GATEWAY_URL` | Unset. Set the key to send Astra requests through the gateway. |

## What it can and can't do

- It edits only inside the layers you pass with `--layer`, and asks first unless you pass `--auto`.
- It reads only your configured layers, the build directory and `TMPDIR`.
- It has no general shell. API keys are removed from the build environment.
- "Full build passed" comes from BitBake's exit code, not from the model.
- The page listens on `127.0.0.1` only and needs the token in its link.
- Approving an edit lets BitBake run that recipe code on your machine, so read the diff.
- Logs, recipes and config that the agent reads are sent to Anthropic or OpenAI. Audio is not.

`tiktoken` uses OpenAI's tokenizer, so its counts are only an estimate for Claude. The page also shows the usage each API reports.

The Triton kernel covers a small part of Whisper's work, so don't expect a large speedup. It is checked against Whisper's own output on your GPU at first use. If it doesn't match, or there is no GPU, the standard code runs instead.

## Optional gateway

Use this when several people or machines share one OpenAI key. It needs Node.js 22 or later.

```bash
cd gateway && npm install
export OPENAI_API_KEY=...
export GATEWAY_KEY="$(openssl rand -hex 32)"
npm start
```

## Tests

```bash
pip install -e '.[voice,test]'
pytest
```

The kernel test uses Triton's CPU interpreter, so it needs no GPU.
