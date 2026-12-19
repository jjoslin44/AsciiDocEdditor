'use strict';
// AsciiDoc source -> HTML (Asciidoctor) -> PDF (headless Chrome/Chromium/Edge).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { pathToFileURL } = require('url');

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

async function toHtml(source, { baseDir, title = 'Document', pageSize = 'Letter', pageNumbers = true }) {
  const { convert } = require('@asciidoctor/core'); // loaded on first export to keep startup fast
  let body = await convert(source, {
    safe: 'safe', // includes can't reach outside the document's folder
    base_dir: baseDir,
    attributes: { showtitle: true, 'source-highlighter!': '' },
  });
  // The HTML is rendered from a temp folder, so point relative links and images back at the document.
  body = body.replace(/(<(?:img|a)\b[^>]*?\b(?:src|href)=")(?!#|[a-z][a-z0-9+.-]*:|\/)([^"]+)"/gi, (all, pre, ref) => {
    const decoded = ref.replace(/&amp;/g, '&');
    return `${pre}${escapeHtml(new URL(decoded, pathToFileURL(baseDir + path.sep)).href)}"`;
  });
  const sizes = [...new Set([...source.matchAll(/\.size-(\d{1,3})\b/g)].map((m) => +m[1]))];
  const css = fs.readFileSync(path.join(__dirname, '..', 'media', 'pdf.css'), 'utf8');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file: https: data:; style-src 'unsafe-inline'">
<title>${escapeHtml(title)}</title>
<style>
@page { size: ${pageSize}; margin: 22mm 20mm; ${pageNumbers ? '@bottom-center { content: counter(page); font: 9pt "Liberation Sans", Arial, Helvetica, sans-serif; color: #666; }' : ''} }
${css}
${sizes.map((n) => `.size-${n} { font-size: ${n}pt; }`).join('\n')}
</style></head><body>
${body}
</body></html>`;
}

function findBrowser(configured) {
  if (configured) {
    if (fs.existsSync(configured)) return configured;
    throw new Error(`The browser set in "asciidocVisual.pdf.browserPath" does not exist: ${configured}`);
  }
  const candidates = [];
  if (process.platform === 'darwin') {
    for (const app of ['Google Chrome', 'Chromium', 'Microsoft Edge', 'Brave Browser']) candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`);
  } else if (process.platform === 'win32') {
    for (const root of [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]) {
      if (root) candidates.push(path.join(root, 'Google/Chrome/Application/chrome.exe'), path.join(root, 'Microsoft/Edge/Application/msedge.exe'));
    }
  } else {
    for (const dir of (process.env.PATH || '').split(':').filter(path.isAbsolute)) {
      for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) candidates.push(path.join(dir, name));
    }
  }
  const found = candidates.find((c) => fs.existsSync(c));
  if (!found) throw new Error('PDF export needs Chrome, Chromium or Edge. Install one, or set "asciidocVisual.pdf.browserPath".');
  return found;
}

/** Returns the PDF as a Buffer. */
async function toPdf(source, options) {
  const browser = findBrowser(options.browserPath);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'asciidoc-visual-'));
  try {
    const htmlFile = path.join(dir, 'document.html');
    const pdfFile = path.join(dir, 'document.pdf');
    await fs.promises.writeFile(htmlFile, await toHtml(source, options));
    const args = ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      `--user-data-dir=${path.join(dir, 'profile')}`, '--no-pdf-header-footer', `--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href];
    const log = await new Promise((resolve, reject) => {
      execFile(browser, args, { timeout: 60000 }, (err, _out, stderr) => {
        if (err && !fs.existsSync(pdfFile)) reject(new Error(err.killed ? 'The browser took too long to create the PDF.' : `The browser could not create the PDF. ${String(stderr).trim().slice(-400)}`));
        else resolve(String(stderr));
      });
    });
    return await fs.promises.readFile(pdfFile).catch(() => { throw new Error(`The browser did not produce a PDF. ${log.trim().slice(-400)}`); });
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

module.exports = { toHtml, toPdf, findBrowser };
