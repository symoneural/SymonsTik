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

  /**
   * `attached` maps the paths the model was shown to their files. Only those, and new files, can change.
   * `whole` says whether the model was shown all of a file, and not a selection or a cut-down copy.
   */
  tool(attached: () => Map<string, vscode.Uri>, whole: (name: string) => boolean, approve: Approve): Tool {
    return {
      name: "edit_file",
      description:
        "Propose an edit to one attached file, or create a new file in the workspace. The user sees a diff and accepts or rejects it.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "The attached file's path exactly as shown, or a new workspace-relative path." },
          old_text: { type: "string", description: "The exact text to replace, copied from the file. It must occur exactly once. Leave it empty only to create a file that doesn't exist yet." },
          new_text: { type: "string", description: "The replacement, or the whole content of a new file." },
          reason: { type: "string", description: "One sentence for the user on what this changes and why." },
        },
        required: ["path", "old_text", "new_text", "reason"],
        additionalProperties: false,
      },
      run: async (input) => {
        const { path: name, new_text } = input;
        if (typeof name !== "string" || !name || typeof new_text !== "string") {
          throw new Error("edit_file needs path, old_text, new_text and reason");
        }
        const old_text = typeof input.old_text === "string" ? input.old_text : "";
        const reason = typeof input.reason === "string" ? input.reason : "";
        const uri = attached().get(name);
        if (old_text) {
          if (!uri) throw new Error(`${name} isn't attached. Ask the user to attach it.`);
          return this.change(uri, name, old_text, new_text, reason, approve);
        }
        if (!uri) return this.create(name, new_text, reason, approve);
        // Smaller models often send a whole file back in place of the text to replace. That is only
        // safe to offer as an edit when the model was shown the whole file. Refused before any diff
        // is shown, so the model can try again.
        if (!whole(name)) {
          throw new Error(`${name} already exists, and you were shown only part of it. Set old_text to the exact text to replace.`);
        }
        return this.rewrite(uri, name, new_text, reason, approve);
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

  /** Replaces a whole attached file with the text the model sent back for it. */
  private async rewrite(uri: vscode.Uri, name: string, newText: string, reason: string, approve: Approve) {
    const doc = await vscode.workspace.openTextDocument(uri);
    const nl = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const before = doc.getText();
    let after = newText.replace(/\r\n/g, "\n").replace(/\n/g, nl);
    if (before.endsWith(nl) && !after.endsWith(nl)) after += nl; // models tend to drop the last line break
    if (after === before) throw new Error("new_text is the same as the file, so nothing would change");
    if (before.length > 2000 && after.length < before.length / 2) {
      throw new Error("new_text is much shorter than the file. To change part of the file, set old_text to the exact text to replace.");
    }
    const { ok, why } = await this.review(before, after, name, reason, approve);
    if (!ok) throw new Error(why);

    if (doc.getText() !== before) throw new Error(`${name} changed while the edit was being reviewed. Propose the edit again.`);
    const wasDirty = doc.isDirty;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(uri, new vscode.Range(doc.positionAt(0), doc.positionAt(before.length)), after);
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
    if (await vscode.workspace.fs.stat(uri).then(() => true, () => false)) {
      throw new Error(`${rel} already exists. Ask the user to attach it, then set old_text to the exact text to replace.`);
    }
    const { ok, why } = await this.review("", text, rel, reason, approve, "new file");
    if (!ok) throw new Error(why);
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(uri, { overwrite: false, contents: new TextEncoder().encode(text) });
    if (!(await vscode.workspace.applyEdit(edit))) throw new Error("that file already exists, or couldn't be created");
    await vscode.window.showTextDocument(uri, { preview: false });
    return `Created ${rel}`;
  }

  private async review(before: string, after: string, name: string, reason: string, approve: Approve, kind = "proposed edit") {
    const [left, right] = [before, after].map((text) => {
      const query = String(this.next++);
      this.texts.set(query, text);
      return vscode.Uri.from({ scheme: SCHEME, path: "/" + name, query }); // the path gives syntax highlighting
    });
    await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(name)} (${kind})`, { preview: true });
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
