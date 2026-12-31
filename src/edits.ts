// Turns the model's proposed edits into a diff the user approves. Nothing changes before that.
import * as path from "node:path";
import * as vscode from "vscode";
import type { Tool } from "./inference";

export interface Proposal { file: string; reason: string }
type Approve = (p: Proposal) => Promise<{ ok: boolean; why: string }>;

const SCHEME = "symonstik-diff";

export class Edits implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private next = 0;

  constructor(context: vscode.ExtensionContext) {
    context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(SCHEME, this));
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.query) ?? "";
  }

  /** `attached` maps the paths the model was shown to their files. Only those, and new files, can change. */
  tool(attached: () => Map<string, vscode.Uri>, approve: Approve): Tool {
    return {
      name: "edit_file",
      description:
        "Propose an edit to one attached file, or create a new file in the workspace. The user sees a diff and accepts or rejects it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "The attached file's path exactly as shown, or a new workspace-relative path." },
          old_text: { type: "string", description: "Text to replace. It must occur exactly once. Empty to create a new file." },
          new_text: { type: "string", description: "The replacement, or the whole content of a new file." },
          reason: { type: "string", description: "One sentence for the user on what this changes and why." },
        },
        required: ["path", "old_text", "new_text", "reason"],
        additionalProperties: false,
      },
      run: async ({ path: name, old_text, new_text, reason }) => {
        const uri = attached().get(name);
        if (!old_text) return this.create(name, new_text, reason, approve);
        if (!uri) throw new Error(`${name} isn't attached. Ask the user to attach it.`);
        return this.change(uri, name, old_text, new_text, reason, approve);
      },
    };
  }

  private async change(uri: vscode.Uri, name: string, oldText: string, newText: string, reason: string, approve: Approve) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const eol = (s: string) => {
      const lf = s.replace(/\r\n/g, "\n");
      return doc.eol === vscode.EndOfLine.CRLF ? lf.replace(/\n/g, "\r\n") : lf;
    };
    const from = eol(oldText), to = eol(newText);
    const find = () => {
      const text = doc.getText();
      const at = text.indexOf(from);
      if (at < 0) throw new Error("old_text wasn't found in the file");
      if (text.indexOf(from, at + 1) >= 0) throw new Error("old_text occurs more than once; include more context");
      return { text, at };
    };
    const { text, at } = find();
    const after = text.slice(0, at) + to + text.slice(at + from.length);
    const { ok, why } = await this.review(text, after, name, reason, approve);
    if (!ok) throw new Error(why);

    const now = find(); // the file may have changed while the user was reading the diff
    const wasDirty = doc.isDirty;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(doc.positionAt(now.at), doc.positionAt(now.at + from.length)), to);
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error("the editor refused the edit");
    if (!wasDirty) await doc.save(); // don't save the user's own unfinished changes
    return `Changed ${name}`;
  }

  private async create(name: string, text: string, reason: string, approve: Approve) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) throw new Error("open a folder first to create files");
    const rel = path.posix.normalize(name.replace(/\\/g, "/"));
    if (path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..") || rel.split("/").includes(".git")) {
      throw new Error("new files must be inside the workspace");
    }
    const uri = vscode.Uri.joinPath(folder.uri, rel);
    const { ok, why } = await this.review("", text, rel, reason, approve);
    if (!ok) throw new Error(why);
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, { overwrite: false, contents: new TextEncoder().encode(text) });
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error("that file already exists, or couldn't be created");
    await vscode.window.showTextDocument(uri, { preview: false });
    return `Created ${rel}`;
  }

  private async review(before: string, after: string, name: string, reason: string, approve: Approve) {
    const [left, right] = [before, after].map((text) => {
      const query = String(this.next++);
      this.texts.set(query, text);
      return vscode.Uri.from({ scheme: SCHEME, path: "/" + name, query }); // the path gives syntax highlighting
    });
    await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(name)} (proposed edit)`, { preview: true });
    try {
      return await approve({ file: name, reason });
    } finally {
      const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(
        (t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === right.toString(),
      );
      await vscode.window.tabGroups.close(tabs);
      this.texts.delete(left.query);
      this.texts.delete(right.query);
    }
  }
}
