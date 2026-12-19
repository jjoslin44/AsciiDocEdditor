'use strict';
const path = require('path');
const crypto = require('crypto');
const vscode = require('vscode');

const DELAY = 700; // ms without changes before the PDF is rebuilt

/** A live PDF of one document, shown beside it. */
class Preview {
  constructor(uri, media, { render, exportPdf, onClose }) {
    this.uri = uri;
    this.render = render;
    this.timer = undefined;
    this.busy = false;
    this.stale = true;
    this.ready = false;
    this.closed = false;
    this.panel = vscode.window.createWebviewPanel('asciidocVisual.preview', `Preview ${path.basename(uri.path)}`,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
    const { panel } = this;
    const subs = [
      panel.webview.onDidReceiveMessage((m) => {
        if (m.type === 'ready') { this.ready = true; this.stale = true; this.update(); }
        if (m.type === 'refresh') { this.stale = true; this.update(); }
        if (m.type === 'pdf') exportPdf();
      }),
      panel.onDidChangeViewState(() => this.update()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.contentChanges.length && e.document.uri.toString() === uri.toString()) this.later();
      }),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('asciidocVisual.pdf', uri)) this.later(); }),
    ];
    panel.onDidDispose(() => {
      this.closed = true;
      clearTimeout(this.timer);
      subs.forEach((s) => s.dispose());
      onClose();
    });
    panel.webview.html = html(panel.webview, media);
  }

  show() {
    this.panel.reveal(undefined, true);
    this.stale = true;
    this.update();
  }

  later() {
    this.stale = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.update(), DELAY);
  }

  post(m) { if (!this.closed) this.panel.webview.postMessage(m); }

  /** Rebuild if something changed. Runs one at a time, and only while the preview is visible. */
  async update() {
    if (this.busy || !this.stale || !this.ready || this.closed || !this.panel.visible) return;
    clearTimeout(this.timer);
    this.busy = true;
    this.stale = false;
    this.post({ type: 'busy' });
    try {
      const pdf = await this.render(await vscode.workspace.openTextDocument(this.uri));
      this.post({ type: 'pdf', data: new Uint8Array(pdf) });
    } catch (e) {
      this.post({ type: 'error', message: e.message });
    }
    this.busy = false;
    if (this.stale) this.later();
  }
}

function html(webview, media) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const uri = (...f) => webview.asWebviewUri(vscode.Uri.joinPath(media, ...f));
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource}; connect-src ${webview.cspSource}; worker-src blob:; img-src blob: data:; font-src data:">
<link rel="stylesheet" href="${uri('preview.css')}">
<title>PDF preview</title></head>
<body data-pdfjs="${uri('pdfjs', 'pdf.min.mjs')}" data-worker="${uri('pdfjs', 'pdf.worker.min.mjs')}">
<div id="bar" role="toolbar" aria-label="Preview">
<button id="refresh" type="button" title="Rebuild the preview">Refresh</button>
<button id="out" type="button" title="Zoom out" aria-label="Zoom out">−</button>
<button id="fit" type="button" title="Fit to width">100%</button>
<button id="in" type="button" title="Zoom in" aria-label="Zoom in">+</button>
<span id="status" role="status">Creating preview…</span>
<button id="export" type="button" title="Save the PDF">Export PDF</button>
</div>
<div id="error" role="alert" hidden></div>
<main id="pages"></main>
<script type="module" nonce="${nonce}" src="${uri('preview.js')}"></script>
</body></html>`;
}

module.exports = { Preview };
