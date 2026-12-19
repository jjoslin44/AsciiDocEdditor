'use strict';
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');
const { toPdf } = require('./pdf');
const { Preview } = require('./preview');

const VIEW_TYPE = 'asciidocVisual.editor';
const lf = (s) => s.replace(/\r\n?/g, '\n');

/** Open visual editors by document URI. */
const sessions = new Map();

class Session {
  constructor(document, panel, context) {
    this.document = document;
    this.panel = panel;
    this.queue = Promise.resolve();
    this.known = null; // the text the webview is showing
    this.flushes = new Map();
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    panel.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.subs = [
      panel.webview.onDidReceiveMessage((m) => this.receive(m)),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document === document && e.contentChanges.length) this.sync();
      }),
      vscode.workspace.onWillSaveTextDocument((e) => {
        // Include anything typed in the last moment before the save.
        if (e.document === document) e.waitUntil(this.flush());
      }),
    ];
    panel.webview.html = html(panel.webview, media);
  }

  dispose() {
    this.subs.forEach((s) => s.dispose());
    this.flushes.forEach((done) => done());
  }

  receive(m) {
    switch (m.type) {
      case 'ready': this.known = null; this.sync(); break;
      case 'edit': this.queue = this.queue.then(() => this.apply(m.text)).catch((e) => vscode.window.showErrorMessage(`AsciiDoc edit failed: ${e.message}`)); break;
      case 'flushed': { const done = this.flushes.get(m.id); if (done) done(); break; }
      case 'source': showSource(this.document.uri); break;
      case 'preview': showPreview(this.document.uri); break;
      case 'pdf': exportPdf(this.document.uri); break;
    }
  }

  /** Push the document to the webview, unless that is already what it shows. */
  sync() {
    const text = lf(this.document.getText());
    if (text === this.known) return;
    this.known = text;
    this.panel.webview.postMessage({ type: 'update', text });
  }

  async apply(text) {
    const { document } = this;
    const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    const next = text.replace(/\n/g, eol);
    const prev = document.getText();
    if (next === prev) { this.known = text; return; }
    // Replace only what changed, so undo steps and diffs stay small.
    let a = 0;
    const max = Math.min(prev.length, next.length);
    while (a < max && prev[a] === next[a]) a++;
    let z = 0;
    while (z < max - a && prev[prev.length - 1 - z] === next[next.length - 1 - z]) z++;
    // Never cut a CRLF in half.
    if (a && prev[a - 1] === '\r') a--;
    if (z && prev[prev.length - z] === '\n' && prev[prev.length - z - 1] === '\r') z--;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(document.uri, new vscode.Range(document.positionAt(a), document.positionAt(prev.length - z)), next.slice(a, next.length - z));
    this.known = text;
    if (!(await vscode.workspace.applyEdit(edit))) {
      this.known = null;
      this.sync(); // read-only file, for example: show what is really there
    }
  }

  /** Wait until everything typed in the webview is in the document. */
  async flush() {
    const id = crypto.randomUUID();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1000);
      this.flushes.set(id, () => { clearTimeout(timer); resolve(); });
      this.panel.webview.postMessage({ type: 'flush', id });
    });
    this.flushes.delete(id);
    await this.queue;
  }
}

function html(webview, media) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const uri = (f) => webview.asWebviewUri(vscode.Uri.joinPath(media, f));
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${uri('editor.css')}">
<title>AsciiDoc Visual Editor</title></head>
<body>
<div id="toolbar" role="toolbar" aria-label="Formatting"></div>
<main id="doc"></main>
<script nonce="${nonce}" src="${uri('asciidoc.js')}"></script>
<script nonce="${nonce}" src="${uri('editor.js')}"></script>
</body></html>`;
}

function activeUri(arg) {
  if (arg instanceof vscode.Uri) return arg;
  const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (tab && tab.input && tab.input.uri instanceof vscode.Uri) return tab.input.uri;
  return vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri;
}

async function showSource(arg) {
  const uri = activeUri(arg);
  if (uri) await vscode.commands.executeCommand('vscode.openWith', uri, 'default', vscode.ViewColumn.Beside);
}

async function newDocument() {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0].uri;
  const uri = await vscode.window.showSaveDialog({
    title: 'New AsciiDoc document',
    saveLabel: 'Create',
    defaultUri: folder && vscode.Uri.joinPath(folder, 'document.adoc'),
    filters: { AsciiDoc: ['adoc', 'asciidoc', 'asc'] },
  });
  if (!uri) return;
  await vscode.workspace.fs.writeFile(uri, new Uint8Array());
  await vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
}

function renderPdf(document) {
  const { uri } = document;
  const config = vscode.workspace.getConfiguration('asciidocVisual.pdf', uri);
  return toPdf(lf(document.getText()), {
    baseDir: path.dirname(uri.fsPath),
    title: path.basename(uri.path).replace(/\.\w+$/, ''),
    pageSize: config.get('pageSize'),
    pageNumbers: config.get('pageNumbers'),
    browserPath: config.get('browserPath'),
  });
}

/** Open previews by document URI. */
const previews = new Map();
let extensionUri;

async function showPreview(arg) {
  const uri = activeUri(arg);
  if (!uri) { vscode.window.showErrorMessage('Open an AsciiDoc file first.'); return; }
  const key = uri.toString();
  const open = previews.get(key);
  const session = sessions.get(key);
  if (session) await session.flush();
  if (open) { open.show(); return; }
  previews.set(key, new Preview(uri, vscode.Uri.joinPath(extensionUri, 'media'), {
    render: renderPdf,
    exportPdf: () => exportPdf(uri),
    onClose: () => previews.delete(key),
  }));
}

/** Where each document was last exported to, so the save dialog appears once per session. */
const pdfTargets = new Map();

async function exportPdf(arg, target) {
  const uri = activeUri(arg);
  if (!uri) { vscode.window.showErrorMessage('Open an AsciiDoc file first.'); return undefined; }
  try {
    const session = sessions.get(uri.toString());
    if (session) await session.flush();
    const document = await vscode.workspace.openTextDocument(uri);
    const name = path.basename(uri.path).replace(/\.\w+$/, '');
    const out = target || pdfTargets.get(uri.toString()) || await vscode.window.showSaveDialog({
      title: 'Export to PDF',
      saveLabel: 'Export',
      defaultUri: uri.with({ path: path.posix.join(path.posix.dirname(uri.path), `${name}.pdf`) }),
      filters: { PDF: ['pdf'] },
    });
    if (!out) return undefined;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Creating ${path.basename(out.path)}…` }, async () => {
      await vscode.workspace.fs.writeFile(out, await renderPdf(document));
    });
    pdfTargets.set(uri.toString(), out);
    vscode.window.showInformationMessage(`Saved ${path.basename(out.path)}`, 'Open').then((choice) => {
      if (choice) vscode.commands.executeCommand('vscode.open', out, vscode.ViewColumn.Beside);
    });
    return out;
  } catch (e) {
    vscode.window.showErrorMessage(`PDF export failed: ${e.message}`);
    return undefined;
  }
}

function activate(context) {
  extensionUri = context.extensionUri;
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(VIEW_TYPE, {
      resolveCustomTextEditor(document, panel) {
        const key = document.uri.toString();
        const session = new Session(document, panel, context);
        sessions.set(key, session);
        panel.onDidDispose(() => {
          session.dispose();
          if (sessions.get(key) === session) sessions.delete(key);
        });
      },
    }, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }),
    vscode.commands.registerCommand('asciidocVisual.new', newDocument),
    vscode.commands.registerCommand('asciidocVisual.open', (arg) => {
      const uri = activeUri(arg);
      if (uri) return vscode.commands.executeCommand('vscode.openWith', uri, VIEW_TYPE);
      return undefined;
    }),
    vscode.commands.registerCommand('asciidocVisual.source', showSource),
    vscode.commands.registerCommand('asciidocVisual.preview', showPreview),
    // VS Code passes menu context as the second argument, so only accept a real URI as a target.
    vscode.commands.registerCommand('asciidocVisual.pdf', (arg, target) => exportPdf(arg, target instanceof vscode.Uri ? target : undefined)),
  );
}

module.exports = { activate, deactivate() {} };
