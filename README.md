# SymonsTik

An extension for Antigravity IDE and VS Code. It adds a chat panel that runs Claude or GPT-6.3 Astra on your own API keys, beside your code.

- Sends the open file with your question. Click its name in the panel to leave it out.
- Attach more files with **+ File**, or right-click a selection and choose **Attach Selection to Chat**.
- Shows each proposed edit as a diff. Nothing changes until you accept it.
- Streams answers, and shows the tokens each one used.

## Set your keys

Add either or both to `~/.bashrc`:

```bash
export OPENAI_API_KEY="..."      # GPT-6.3 Astra
export ANTHROPIC_API_KEY="..."   # Claude
```

Then quit the IDE completely and reopen it. If a model still says "no key", start the IDE from a terminal so that it picks up your shell's environment.

## Install

Build the extension (Node.js 22 or later):

```bash
git clone https://github.com/symoneural/SymonsTik
cd SymonsTik
npm install
npm run package
```

In the IDE, open the Command Palette, run **Extensions: Install from VSIX...**, and choose `symonstik.vsix`. The SymonsTik icon appears in the side bar.

## Good to know

- Attached files and the conversation go to Anthropic or OpenAI, whichever model you pick. API use is billed to your key.
- Files that usually hold secrets, such as `.env` and private keys, are not sent just because they are open.
- The model can edit only files you attached, or create new ones in the workspace. It can't run commands.
- This is a separate panel. It doesn't change the IDE's own model picker.
- To change which models are listed, search for "SymonsTik" in Settings.

Built on [anthropic-sdk-typescript](https://github.com/anthropics/anthropic-sdk-typescript) and [openai-node](https://github.com/openai/openai-node).
