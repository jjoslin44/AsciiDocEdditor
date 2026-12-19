// Shows the PDF in the preview panel, using PDF.js.
const vscode = acquireVsCodeApi();
const $ = (id) => document.getElementById(id);
const view = $('pages');
const PAD = 24;

let doc = null;
let pages = []; // [{ page, el, w, h, canvasScale }]
let zoom = 1; // 1 = fit to width
let drawing = 0; // raised to abandon an older layout
let watcher = null;

const { pdfjs, worker } = document.body.dataset;
// Web workers can't load from a webview URL directly, so go through a blob.
const ready = (async () => {
  const [lib, code] = await Promise.all([import(pdfjs), fetch(worker).then((r) => r.text())]);
  lib.GlobalWorkerOptions.workerPort = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })), { type: 'module' });
  return lib;
})();

const scaleFor = (w) => (Math.max(view.clientWidth - PAD, 80) / w) * zoom;

async function draw(p) {
  const scale = scaleFor(p.w);
  if (p.scale === scale) return;
  p.scale = scale;
  const viewport = p.page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await p.page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
  if (p.scale === scale) p.el.replaceChildren(canvas); // the old picture stays until the new one is done
}

function size(p) {
  const s = scaleFor(p.w);
  p.el.style.width = `${p.w * s}px`;
  p.el.style.height = `${p.h * s}px`;
}

// Draw pages only as they come into view, so long documents stay light.
function watch() {
  if (watcher) watcher.disconnect();
  watcher = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = pages.find((x) => x.el === e.target);
      if (!p) continue;
      if (e.isIntersecting) draw(p).catch(fail);
      else { p.el.replaceChildren(); p.scale = 0; }
    }
  }, { root: view, rootMargin: '800px' });
  pages.forEach((p) => watcher.observe(p.el));
}

async function show(data) {
  const mine = ++drawing;
  const lib = await ready;
  const next = await lib.getDocument({ data, isEvalSupported: false }).promise;
  const list = [];
  for (let n = 1; n <= next.numPages; n++) {
    const page = await next.getPage(n);
    const { width: w, height: h } = page.getViewport({ scale: 1 });
    const el = document.createElement('div');
    el.className = 'page';
    el.setAttribute('role', 'img');
    el.setAttribute('aria-label', `Page ${n} of ${next.numPages}`);
    const p = { page, el, w, h, scale: 0 };
    size(p);
    list.push(p);
  }
  // Draw what is about to be on screen first, then swap, so updates don't flicker or jump.
  const top = view.scrollTop;
  let y = 0;
  for (const p of list) {
    const height = p.h * scaleFor(p.w) + 12;
    if (y < top + view.clientHeight && y + height > top) await draw(p);
    y += height;
  }
  if (mine !== drawing) { next.loadingTask.destroy(); return; }
  const old = doc;
  doc = next;
  pages = list;
  view.replaceChildren(...list.map((p) => p.el));
  view.scrollTop = top;
  watch();
  if (old) old.loadingTask.destroy();
  $('error').hidden = true;
  $('status').textContent = `${next.numPages} page${next.numPages === 1 ? '' : 's'}`;
}

function fail(e) {
  if (e && e.name === 'RenderingCancelledException') return;
  $('error').textContent = `Preview failed: ${(e && e.message) || e}`;
  $('error').hidden = false;
  $('status').textContent = '';
}

function relayout() {
  const at = view.scrollHeight ? view.scrollTop / view.scrollHeight : 0;
  pages.forEach(size);
  view.scrollTop = at * view.scrollHeight;
  $('fit').textContent = `${Math.round(zoom * 100)}%`;
  watch();
}

function setZoom(z) { zoom = Math.min(4, Math.max(0.25, z)); relayout(); }

$('in').onclick = () => setZoom(zoom * 1.2);
$('out').onclick = () => setZoom(zoom / 1.2);
$('fit').onclick = () => setZoom(1);
$('refresh').onclick = () => vscode.postMessage({ type: 'refresh' });
$('export').onclick = () => vscode.postMessage({ type: 'pdf' });

let width = view.clientWidth;
new ResizeObserver(() => { if (view.clientWidth !== width) { width = view.clientWidth; relayout(); } }).observe(view);

window.addEventListener('message', ({ data: m }) => {
  if (m.type === 'busy') $('status').textContent = 'Updating…';
  if (m.type === 'pdf') show(m.data).catch(fail);
  if (m.type === 'error') fail(m.message);
});
vscode.postMessage({ type: 'ready' });
