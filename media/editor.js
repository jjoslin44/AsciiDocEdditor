// The visual editor (runs inside the VS Code webview).
(function () {
  'use strict';
  const A = window.AsciiDoc;
  const vscode = acquireVsCodeApi();
  const root = document.getElementById('doc');
  const toolbar = document.getElementById('toolbar');
  const SIZES = [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 72];
  const BASE_SIZES = [11, 24, 18, 15, 13, 12, 11]; // by style; matches editor.css and pdf.css
  const STYLES = ['Paragraph', 'Title', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5'];

  let lead = '';
  let blocks = [];
  let shown = null; // last text exchanged with VS Code
  let timer = 0;
  let cur = null; // { field, start, end }: the last selection, kept while the toolbar has focus
  let pending = null; // formatting chosen with nothing selected, for the next typed text

  // ------------------------------------------------------------ helpers

  function h(tag, props = {}, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'class') el.className = v;
      else if (v !== false && v !== null && v !== undefined) el.setAttribute(k, v);
    }
    el.append(...kids);
    return el;
  }

  const textBlock = (runs = [], level = 0, align = '') => ({ kind: 'text', level, runs, align, prefix: [] });
  const listBlock = (items, align = '') => ({ kind: 'list', items, align, prefix: [] });
  const isBlankText = (b) => b.kind === 'text' && A.isEmpty(b.runs) && !(b.prefix && b.prefix.length);

  // ------------------------------------------------------------ runs <-> DOM

  function renderRuns(el, runs) {
    el.textContent = '';
    for (const r of runs) {
      const nodes = [];
      if (r.raw !== undefined) nodes.push(h('span', { class: 'chip', contenteditable: 'false', 'data-raw': r.raw, title: 'AsciiDoc markup, kept as is' }, r.raw));
      else r.t.split('\n').forEach((t, n) => { if (n) nodes.push(h('br')); if (t) nodes.push(document.createTextNode(t)); });
      let wrap = nodes;
      if (r.i) wrap = [h('i', {}, ...wrap)];
      if (r.b) wrap = [h('b', {}, ...wrap)];
      if (r.s) { const s = h('span', { 'data-size': r.s }, ...wrap); s.style.fontSize = r.s + 'pt'; wrap = [s]; }
      el.append(...wrap);
    }
    const last = runs[runs.length - 1];
    // A final line break needs something after it to be visible.
    if (last && last.raw === undefined && last.t.endsWith('\n')) el.append(h('br', { 'data-fill': '1' }));
    el.classList.toggle('empty', !A.runsLen(runs));
  }

  const isBlockTag = (n) => /^(P|DIV|LI|H[1-6]|TR|UL|OL|TABLE|BLOCKQUOTE|PRE)$/.test(n.tagName);

  // Also used on pasted HTML, so it only ever reads text and the formatting we support.
  function readRuns(el) {
    const out = [];
    const walk = (node, fmt) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) { out.push({ t: n.data.replace(/\n/g, ' '), ...fmt }); continue; }
        if (n.nodeType !== 1 || /^(STYLE|SCRIPT|TITLE|HEAD|META)$/.test(n.tagName)) continue;
        if (n.dataset.raw !== undefined) { out.push({ raw: n.dataset.raw, ...fmt }); continue; }
        if (n.tagName === 'BR') { if (!n.dataset.fill) out.push({ t: '\n', ...fmt }); continue; }
        const f = { ...fmt };
        const w = n.style.fontWeight;
        if (/^(B|STRONG|TH)$/.test(n.tagName) && w !== 'normal' && w !== '400') f.b = true;
        if (/^(bold|[6-9]00)$/.test(w)) f.b = true;
        if (/^(I|EM)$/.test(n.tagName) || n.style.fontStyle === 'italic') f.i = true;
        if (n.dataset.size) f.s = +n.dataset.size;
        if (isBlockTag(n) && out.length && !/\n$/.test(out[out.length - 1].t || '')) out.push({ t: '\n' });
        walk(n, f);
        if (isBlockTag(n) && out.length && !/\n$/.test(out[out.length - 1].t || '')) out.push({ t: '\n' });
      }
    };
    walk(el, {});
    return A.normRuns(out);
  }

  const nodeLen = (n) => {
    if (n.nodeType === 3) return n.length;
    if (n.nodeType !== 1) return 0;
    if (n.dataset.raw !== undefined) return 1;
    if (n.tagName === 'BR') return n.dataset.fill ? 0 : 1;
    let s = 0;
    n.childNodes.forEach((c) => { s += nodeLen(c); });
    return s;
  };

  function offsetOf(el, node, off) {
    const chip = (node.nodeType === 1 ? node : node.parentElement).closest('.chip');
    if (chip && el.contains(chip)) { off = Array.prototype.indexOf.call(chip.parentNode.childNodes, chip) + (off ? 1 : 0); node = chip.parentNode; }
    let total = node.nodeType === 3 ? off : 0;
    if (node.nodeType === 1) for (let i = 0; i < off; i++) total += nodeLen(node.childNodes[i]);
    for (let n = node; n !== el; n = n.parentNode) {
      for (let p = n.previousSibling; p; p = p.previousSibling) total += nodeLen(p);
    }
    return total;
  }

  function pointAt(el, off) {
    let left = off;
    const walk = (node) => {
      for (let i = 0; i < node.childNodes.length; i++) {
        const n = node.childNodes[i];
        if (n.nodeType === 3) {
          if (left <= n.length) return [n, left];
          left -= n.length;
        } else if (n.nodeType === 1) {
          if (n.tagName === 'BR' || n.dataset.raw !== undefined) {
            if (left === 0) return [node, i];
            left -= nodeLen(n);
          } else { const r = walk(n); if (r) return r; }
        }
      }
      return null;
    };
    return walk(el) || [el, el.lastChild && el.lastChild.nodeType === 1 && el.lastChild.dataset.fill ? el.childNodes.length - 1 : el.childNodes.length];
  }

  function select(field, start, end = start) {
    const { el } = field;
    if (field.raw) { el.focus(); el.setSelectionRange(Math.min(start, el.value.length), Math.min(end, el.value.length)); return; }
    el.focus({ preventScroll: true });
    const len = nodeLen(el);
    const a = pointAt(el, Math.min(start, len));
    const b = pointAt(el, Math.min(end, len));
    getSelection().setBaseAndExtent(a[0], a[1], b[0], b[1]);
    cur = { field, start: Math.min(start, len), end: Math.min(end, len) };
    el.scrollIntoView({ block: 'nearest' });
    refreshToolbar();
  }

  function readSelection(field) {
    const s = getSelection();
    if (!s.rangeCount || !field.el.contains(s.anchorNode) || !field.el.contains(s.focusNode)) return null;
    const r = s.getRangeAt(0);
    return { field, start: offsetOf(field.el, r.startContainer, r.startOffset), end: offsetOf(field.el, r.endContainer, r.endOffset) };
  }

  // ------------------------------------------------------------ fields
  // A field is one editable piece of text: a text box, a list item or a table cell.

  function makeField(block, holder, key, { placeholder = '', cls = '', item = null } = {}) {
    const el = h('div', { class: 'field ' + cls, contenteditable: 'true', spellcheck: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': placeholder || 'Text', 'data-placeholder': placeholder });
    const field = {
      el, block, item,
      get runs() { return holder[key]; },
      set runs(v) { holder[key] = v; },
      draw() { renderRuns(el, holder[key]); },
      read() { holder[key] = readRuns(el); el.classList.toggle('empty', !A.runsLen(holder[key])); },
    };
    el.field = field;
    field.draw();
    return field;
  }

  // ------------------------------------------------------------ drawing

  function drawBlock(b) {
    const el = h('div', { class: 'block ' + b.kind });
    b.fields = [];
    if (b.prefix && b.prefix.length) el.append(h('div', { class: 'tag', title: 'AsciiDoc attributes, kept as is' }, b.prefix.join('\n')));
    if (b.kind === 'text') {
      const f = makeField(b, b, 'runs', { placeholder: b.level ? STYLES[b.level] : 'Type here…', cls: b.level ? 'l' + b.level : '' });
      b.fields.push(f);
      el.append(f.el);
    } else if (b.kind === 'list') {
      const marks = markers(b.items);
      b.items.forEach((it, n) => {
        const f = makeField(b, it, 'runs', { placeholder: 'List item', item: it });
        b.fields.push(f);
        el.append(h('div', { class: 'item', 'data-level': it.level }, h('span', { class: 'marker', 'aria-hidden': 'true' }, marks[n]), f.el));
      });
    } else if (b.kind === 'table') {
      const table = h('table');
      const total = b.cols.reduce((x, y) => x + y, 0) || 1;
      const group = h('colgroup');
      b.cols.forEach((c) => { const col = h('col'); col.style.width = (100 * c) / total + '%'; group.append(col); });
      table.append(group);
      b.rows.forEach((row, r) => {
        const tr = h('tr');
        row.forEach((_, c) => {
          const f = makeField(b, row, c);
          f.row = r;
          f.col = c;
          f.el.setAttribute('aria-label', `Row ${r + 1}, column ${c + 1}`);
          b.fields.push(f);
          tr.append(h(b.header && r === 0 ? 'th' : 'td', {}, f.el));
        });
        table.append(tr);
      });
      const tool = (label, fn) => h('button', { type: 'button', onmousedown: (e) => e.preventDefault(), onclick: fn }, label);
      el.append(table, h('div', { class: 'tabletools' },
        tool('+ Row', () => tableOp(b, 'addRow')), tool('+ Column', () => tableOp(b, 'addCol')),
        tool('− Row', () => tableOp(b, 'delRow')), tool('− Column', () => tableOp(b, 'delCol')),
        tool(b.header ? 'Header row: on' : 'Header row: off', () => tableOp(b, 'header'))));
    } else {
      const ta = h('textarea', { spellcheck: 'false', rows: 1, 'aria-label': 'AsciiDoc source' });
      ta.value = b.text;
      const f = { el: ta, block: b, raw: true };
      ta.field = f;
      b.fields.push(f);
      ta.addEventListener('input', () => { b.text = ta.value; fit(ta); changed(b); });
      el.append(h('div', { class: 'tag' }, 'AsciiDoc source'), ta);
    }
    const act = (label, title, fn) => h('button', { type: 'button', title, 'aria-label': title, onmousedown: (e) => e.preventDefault(), onclick: fn }, label);
    el.append(h('div', { class: 'tools' },
      act('↑', 'Move up', () => move(b, -1)), act('↓', 'Move down', () => move(b, 1)), act('✕', 'Delete', () => remove(b))));
    if (b.el && b.el.parentNode) b.el.replaceWith(el);
    el.append(h('div', { class: 'adder' },
      h('button', { type: 'button', tabindex: '-1', title: 'Add a box here', 'aria-label': 'Add a box here', onmousedown: (e) => e.preventDefault(), onclick: () => addAbove(b) }, '+')));
    b.el = el;
    showAlign(b);
    if (b.kind === 'raw') fit(b.fields[0].el);
    return el;
  }

  const alignOf = (f) => {
    const { block: b } = f;
    return (b.kind === 'table' ? b.aligns && b.aligns[f.row] && b.aligns[f.row][f.col] : b.align) || '';
  };
  const showAlign = (b) => {
    b.el.dataset.align = b.align || '';
    b.fields.forEach((f) => { if (!f.raw) f.el.style.textAlign = alignOf(f); });
  };

  function fit(ta) {
    ta.style.height = 'auto';
    if (ta.scrollHeight) ta.style.height = ta.scrollHeight + 'px';
  }

  function drawAll() {
    root.textContent = '';
    blocks.forEach((b) => root.append(drawBlock(b)));
    blocks.forEach((b) => { if (b.kind === 'raw') fit(b.fields[0].el); });
  }

  const roman = (n) => [[10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']].reduce((s, [v, c]) => { while (n >= v) { s += c; n -= v; } return s; }, '');
  const alpha = (n) => (n > 26 ? alpha(Math.floor((n - 1) / 26)) : '') + String.fromCharCode(97 + ((n - 1) % 26));
  // Same numbering styles Asciidoctor uses: 1. a. i. A. I.
  const NUMBERS = [String, alpha, roman, (n) => alpha(n).toUpperCase(), (n) => roman(n).toUpperCase()];

  function markers(items) {
    const counts = [];
    return items.map((it, n) => {
      counts.length = it.level;
      counts[it.level - 1] = (counts[it.level - 1] || 0) + 1;
      return it.ordered ? NUMBERS[A.markerDepth(items, n) - 1](counts[it.level - 1]) + '.' : ['•', '◦', '▪'][Math.min(it.level, 3) - 1];
    });
  }

  // ------------------------------------------------------------ changes

  function changed(...edited) {
    edited.forEach((b) => { b.src = null; });
    tidyEnd();
    clearTimeout(timer);
    timer = setTimeout(flush, 250);
  }

  function flush() {
    clearTimeout(timer);
    timer = 0;
    const text = A.serialize({ lead, blocks });
    if (text === shown) return;
    shown = text;
    vscode.postMessage({ type: 'edit', text });
  }

  // There is always exactly one empty text box at the end.
  function tidyEnd() {
    const last = blocks[blocks.length - 1];
    if (!last || !isBlankText(last) || last.level) {
      const b = textBlock();
      blocks.push(b);
      root.append(drawBlock(b));
      return;
    }
    while (blocks.length > 1) {
      const [p, e] = blocks.slice(-2);
      if (!isBlankText(p) || p.level || !isBlankText(e) || e.el.contains(document.activeElement)) break;
      blocks.pop();
      e.el.remove();
    }
  }

  // Replace `block` with other blocks (or insert after it when `keep` is set).
  function splice(block, next, keep = false) {
    let at = blocks.indexOf(block);
    if (keep) {
      // Don't come between a title and the header lines that belong to it.
      while (blocks[at].gap === '\n' && blocks[at].level === 1 && blocks[at + 1] && blocks[at + 1].kind === 'raw') at++;
      next.forEach((b, n) => { blocks[at + n].el.after(drawBlock(b)); blocks.splice(at + n + 1, 0, b); });
    } else {
      const anchor = block.el;
      blocks.splice(at, 1, ...next);
      next.forEach((b) => anchor.before(drawBlock(b)));
      anchor.remove();
    }
  }

  function addAbove(b) {
    const p = textBlock();
    const prev = blocks[blocks.indexOf(b) - 1];
    if (prev) splice(prev, [p], true);
    else { blocks.unshift(p); b.el.before(drawBlock(p)); }
    select(p.fields[0], 0);
    changed();
  }

  function remove(b) {
    const at = blocks.indexOf(b);
    const hadFocus = cur && cur.field.block === b;
    blocks.splice(at, 1);
    b.el.remove();
    if (hadFocus) cur = null;
    changed();
    const near = blocks[Math.min(at, blocks.length - 1)];
    if (hadFocus) select(near.fields[0], 0);
  }

  function move(b, by) {
    const at = blocks.indexOf(b);
    const to = at + by;
    if (to < 0 || to >= blocks.length || (by > 0 && isBlankText(blocks[to]) && to === blocks.length - 1)) return;
    blocks.splice(at, 1);
    blocks.splice(to, 0, b);
    if (by < 0) blocks[to + 1].el.before(b.el);
    else blocks[to - 1].el.after(b.el);
    changed();
  }

  // ------------------------------------------------------------ lists

  // Levels never skip a step, and items of one list share its type.
  function fixItems(items) {
    const stack = [];
    for (const it of items) {
      it.level = Math.max(1, Math.min(it.level, stack.length + 1, 5));
      stack.length = Math.min(stack.length, it.level);
      if (stack.length === it.level) it.ordered = stack[it.level - 1];
      else stack.push(it.ordered);
    }
  }

  function siblings(items, at) {
    const lv = items[at].level;
    let a = at;
    let z = at;
    while (a > 0 && items[a - 1].level >= lv) a--;
    while (z < items.length - 1 && items[z + 1].level >= lv) z++;
    return items.slice(a, z + 1).filter((it) => it.level === lv);
  }

  function redrawList(b, item, start, end) {
    fixItems(b.items);
    drawBlock(b);
    changed(b);
    select(b.fields[b.items.indexOf(item)], start, end);
  }

  function indent(f, by) {
    const { items } = f.block;
    const at = items.indexOf(f.item);
    if (by > 0 && (at === 0 || f.item.level > items[at - 1].level || f.item.level >= 5)) return;
    if (by < 0 && f.item.level === 1) return;
    const lv = f.item.level;
    const { start, end } = cur;
    for (let n = at + 1; n < items.length && items[n].level > lv; n++) items[n].level += by;
    f.item.level += by;
    redrawList(f.block, f.item, start, end);
  }

  // Turn one list item into its own block, splitting the list around it.
  function breakOut(f, block) {
    const b = f.block;
    const at = b.items.indexOf(f.item);
    const before = b.items.slice(0, at);
    const after = b.items.slice(at + 1);
    fixItems(after);
    const parts = [block];
    if (before.length) parts.unshift({ ...listBlock(before, b.align), prefix: b.prefix });
    if (after.length) parts.push(listBlock(after, b.align));
    splice(b, parts);
    changed(...parts);
  }

  function setList(ordered) {
    const f = cur && cur.field;
    if (f && f.item) {
      const group = siblings(f.block.items, f.block.items.indexOf(f.item));
      if (f.item.ordered !== ordered) {
        group.forEach((it) => { it.ordered = ordered; });
        redrawList(f.block, f.item, cur.start, cur.end);
      } else {
        const { start, end } = cur;
        const p = textBlock(f.runs, 0, f.block.align);
        breakOut(f, p);
        select(p.fields[0], start, end);
      }
      return;
    }
    if (f && f.block.kind === 'text') {
      const { start } = cur;
      let items = A.splitLines(f.runs).filter((l) => !A.isEmpty(l)).map((runs) => ({ level: 1, ordered, runs }));
      if (!items.length) items = [{ level: 1, ordered, runs: [] }];
      const b = { ...listBlock(items, f.block.align), prefix: f.block.prefix };
      splice(f.block, [b]);
      changed(b);
      let n = 0;
      let off = start;
      while (n < items.length - 1 && off > A.runsLen(items[n].runs)) { off -= A.runsLen(items[n].runs) + 1; n++; }
      select(b.fields[n], Math.max(off, 0));
      return;
    }
    const b = listBlock([{ level: 1, ordered, runs: [] }]);
    insertBlock(b);
  }

  function insertBlock(b) {
    const at = cur && blocks.includes(cur.field.block) ? cur.field.block : blocks[blocks.length - 1];
    splice(at, [b], !isBlankText(at));
    changed(b);
    select(b.fields[0], 0);
  }

  // ------------------------------------------------------------ tables

  function insertTable() {
    insertBlock({ kind: 'table', header: true, cols: [1, 1, 1], rows: [0, 1, 2].map(() => [[], [], []]), aligns: [0, 1, 2].map(() => ['', '', '']), prefix: [] });
  }

  function tableOp(b, op) {
    const f = cur && cur.field.block === b ? cur.field : b.fields[0];
    let { row, col } = f;
    const { aligns } = b;
    if (op === 'addRow') { b.rows.splice(row + 1, 0, b.cols.map(() => [])); aligns.splice(row + 1, 0, [...aligns[row]]); row++; }
    if (op === 'addCol') { b.cols.splice(col + 1, 0, b.cols[col]); b.rows.forEach((r) => r.splice(col + 1, 0, [])); aligns.forEach((r) => r.splice(col + 1, 0, r[col])); col++; }
    if (op === 'delRow') { if (b.rows.length === 1) { remove(b); return; } b.rows.splice(row, 1); aligns.splice(row, 1); row = Math.min(row, b.rows.length - 1); }
    if (op === 'delCol') { if (b.cols.length === 1) { remove(b); return; } b.cols.splice(col, 1); b.rows.forEach((r) => r.splice(col, 1)); aligns.forEach((r) => r.splice(col, 1)); col = Math.min(col, b.cols.length - 1); }
    if (op === 'header') b.header = !b.header;
    drawBlock(b);
    changed(b);
    select(b.fields[row * b.cols.length + col], 0);
  }

  // ------------------------------------------------------------ formatting

  // Formatting at the caret or of the whole selection.
  function formatNow() {
    if (!cur || cur.field.raw) return {};
    const { field: { runs }, start, end } = cur;
    if (start === end) {
      if (pending) return pending;
      const [r] = A.sliceRuns(runs, Math.max(start - 1, 0), Math.max(start, 1));
      return r ? { b: r.b, i: r.i, s: r.s } : {};
    }
    const sel = A.sliceRuns(runs, start, end);
    const vis = sel.filter((r) => r.raw !== undefined || r.t.trim());
    const all = (k) => vis.length > 0 && vis.every((r) => r[k]);
    const s = vis.length && vis.every((r) => r.s === vis[0].s) ? vis[0].s : undefined;
    return { b: all('b'), i: all('i'), s, mixed: vis.some((r) => r.s !== (vis[0] || {}).s) };
  }

  function format(prop, value) {
    if (!cur || cur.field.raw) return;
    const { field } = cur;
    let { start, end } = cur;
    const now = formatNow();
    const v = value === undefined ? !now[prop] : value;
    const keep = [start, end];
    if (start === end) {
      // Size applies to the whole box when nothing is selected; bold and italic to what is typed next.
      if (prop !== 's' || A.isEmpty(field.runs)) {
        pending = { b: now.b, i: now.i, s: now.s, [prop]: v || undefined };
        select(field, start);
        return;
      }
      start = 0;
      end = A.runsLen(field.runs);
    }
    field.runs = A.formatRuns(field.runs, start, end, prop, v);
    field.draw();
    changed(field.block);
    select(field, ...keep);
  }

  function setAlign(align) {
    if (!cur || cur.field.raw) return;
    const { field: f, start, end } = cur;
    const { block: b } = f;
    if (b.kind === 'table') b.aligns[f.row][f.col] = align;
    else {
      b.align = align;
      b.prefix = b.prefix.map((l) => l.replace(/^(\[[.#%\w-]*)\.text-justify(?![\w-])/, '$1')).filter((l) => l !== '[]');
    }
    showAlign(b);
    changed(b);
    select(f, start, end);
  }

  function setLevel(level) {
    if (!cur || cur.field.raw || cur.field.block.kind === 'table') return;
    const { field: f, start, end } = cur;
    if (f.item) {
      const p = textBlock(f.runs, level, f.block.align);
      breakOut(f, p);
      select(p.fields[0], start, end);
      return;
    }
    f.block.level = level;
    drawBlock(f.block);
    changed(f.block);
    select(f.block.fields[0], start, end);
  }

  // Replace the selection (or insert at the caret) and redraw.
  function insertRuns(field, start, end, runs) {
    field.runs = A.normRuns([...A.sliceRuns(field.runs, 0, start), ...runs, ...A.sliceRuns(field.runs, end)]);
    field.draw();
    changed(field.block);
    select(field, start + A.runsLen(runs));
  }

  // ------------------------------------------------------------ typing

  root.addEventListener('beforeinput', (e) => {
    const f = e.target.field;
    if (!f || f.raw) return;
    if (/^format/.test(e.inputType) || /^history/.test(e.inputType)) { e.preventDefault(); return; }
    if (e.inputType === 'insertParagraph' || e.inputType === 'insertLineBreak') { e.preventDefault(); return; }
    if (pending && e.inputType === 'insertText' && e.data) {
      const sel = readSelection(f);
      if (!sel) return;
      e.preventDefault();
      const fmt = pending;
      pending = null;
      insertRuns(f, sel.start, sel.end, [{ t: e.data, ...fmt }]);
    }
  });

  root.addEventListener('input', (e) => {
    const f = e.target.field;
    if (!f || f.raw) return;
    f.read();
    pending = null;
    cur = readSelection(f) || cur;
    changed(f.block);
  });

  root.addEventListener('copy', copy);
  root.addEventListener('cut', (e) => {
    const sel = copy(e);
    if (sel) insertRuns(sel.field, sel.start, sel.end, []);
  });

  function copy(e) {
    const f = e.target.closest && e.target.closest('.field');
    const sel = f && readSelection(f.field);
    if (!sel || sel.start === sel.end) return null;
    const runs = A.sliceRuns(sel.field.runs, sel.start, sel.end);
    const box = h('div');
    renderRuns(box, runs);
    e.clipboardData.setData('text/html', box.innerHTML);
    e.clipboardData.setData('text/plain', runs.map((r) => (r.raw !== undefined ? r.raw : r.t)).join(''));
    e.preventDefault();
    return sel;
  }

  root.addEventListener('paste', (e) => {
    const el = e.target.closest && e.target.closest('.field');
    const sel = el && readSelection(el.field);
    if (!sel) return; // source boxes paste normally
    e.preventDefault();
    const f = sel.field;
    const html = e.clipboardData.getData('text/html');
    const plain = e.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n');
    const { b, i, s } = formatNow();
    let runs = html ? readRuns(new DOMParser().parseFromString(html, 'text/html').body) : [{ t: plain, b, i, s }];
    if (A.isEmpty(runs)) runs = [{ t: plain }];
    const lines = A.splitLines(runs);
    while (lines.length > 1 && A.isEmpty(lines[lines.length - 1])) lines.pop();
    while (lines.length > 1 && A.isEmpty(lines[0])) lines.shift();
    pending = null;

    // In a list every pasted line is an item.
    if (f.item && lines.length > 1) {
      const parts = lines.filter((l) => !A.isEmpty(l));
      const tail = A.sliceRuns(f.runs, sel.end);
      const { items } = f.block;
      const fresh = parts.slice(1).map((r) => ({ level: f.item.level, ordered: f.item.ordered, runs: r }));
      f.item.runs = A.normRuns([...A.sliceRuns(f.runs, 0, sel.start), ...parts[0]]);
      items.splice(items.indexOf(f.item) + 1, 0, ...fresh);
      const last = fresh[fresh.length - 1] || f.item;
      const off = A.runsLen(last.runs);
      last.runs = A.normRuns([...last.runs, ...tail]);
      redrawList(f.block, last, off);
      return;
    }
    // In a text box, blank lines (or any new line in a heading) start a new box.
    const groups = [[]];
    for (const l of lines) {
      const g = groups[groups.length - 1];
      if (A.isEmpty(l) || (f.block.level && g.length)) { if (g.length) groups.push([]); if (A.isEmpty(l)) continue; }
      groups[groups.length - 1].push(l);
    }
    const joined = groups.filter((g) => g.length).map((g) => g.flatMap((l, n) => (n ? [{ t: '\n' }, ...l] : l)));
    if (!joined.length) joined.push([{ t: plain.replace(/\n/g, ' ') }]);
    if (f.block.kind !== 'text' || joined.length === 1) {
      insertRuns(f, sel.start, sel.end, joined.flatMap((g, n) => (n ? [{ t: '\n' }, ...g] : g)));
      return;
    }
    const tail = A.sliceRuns(f.runs, sel.end);
    f.runs = A.normRuns([...A.sliceRuns(f.runs, 0, sel.start), ...joined[0]]);
    f.draw();
    const rest = joined.slice(1).map((r) => textBlock(A.normRuns(r), 0, f.block.level ? '' : f.block.align));
    const last = rest[rest.length - 1];
    const off = A.runsLen(last.runs);
    last.runs = A.normRuns([...last.runs, ...tail]);
    splice(f.block, rest, true);
    changed(f.block, ...rest);
    select(last.fields[0], off);
  });

  root.addEventListener('drop', (e) => { if (!e.target.field || !e.target.field.raw) e.preventDefault(); });

  // Vertical edge test, so the arrow keys can step from one box to the next.
  function atEdge(f, dir) {
    if (f.raw) {
      const { value, selectionStart: s, selectionEnd: t } = f.el;
      return s === t && (dir < 0 ? !value.slice(0, s).includes('\n') : !value.slice(s).includes('\n'));
    }
    const s = getSelection();
    if (!s.isCollapsed || !s.rangeCount) return false;
    const rect = s.getRangeAt(0).getClientRects()[0];
    if (!rect) return !A.runsLen(f.runs) || (dir < 0 ? cur.start === 0 : cur.start === A.runsLen(f.runs));
    const box = f.el.getBoundingClientRect();
    return dir < 0 ? rect.top - box.top < rect.height * 0.7 : box.bottom - rect.bottom < rect.height * 0.7;
  }

  function step(f, dir) {
    const { block: b } = f;
    if (b.kind === 'table') {
      const same = b.fields[(f.row + dir) * b.cols.length + f.col];
      if (same) return same;
    } else {
      const n = b.fields[b.fields.indexOf(f) + dir];
      if (n) return n;
    }
    const nb = blocks[blocks.indexOf(b) + dir];
    return nb ? nb.fields[dir > 0 ? 0 : nb.kind === 'table' ? nb.fields.length - nb.cols.length : nb.fields.length - 1] : null;
  }

  root.addEventListener('keydown', (e) => {
    const f = e.target.field;
    if (!f || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey && /^[szy]$/i.test(e.key)) { flush(); return; } // VS Code handles save, undo and redo
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod && !e.shiftKey && !e.altKey) {
      const dir = e.key === 'ArrowUp' ? -1 : 1;
      if (!atEdge(f, dir)) return;
      const to = step(f, dir);
      if (to) {
        e.preventDefault();
        const len = to.raw ? to.el.value.length : A.runsLen(to.runs);
        select(to, f.raw ? (dir < 0 ? len : 0) : Math.min(cur ? cur.start : 0, len));
      }
      return;
    }
    if (f.raw) {
      if (e.key === 'Backspace' && !f.el.value) { e.preventDefault(); cur = { field: f, start: 0, end: 0 }; remove(f.block); }
      return;
    }
    const sel = readSelection(f);
    if (!sel) return;
    cur = sel;
    if (mod && !e.altKey && !e.shiftKey && /^[bi]$/i.test(e.key)) { e.preventDefault(); e.stopPropagation(); format(e.key.toLowerCase()); return; }
    if (e.key === 'Enter' && !mod) { e.preventDefault(); enter(f, sel, e.shiftKey); return; }
    if (e.key === 'Tab' && !mod) {
      if (f.item) { e.preventDefault(); indent(f, e.shiftKey ? -1 : 1); } else if (f.block.kind === 'table') {
        const n = f.block.fields.indexOf(f) + (e.shiftKey ? -1 : 1);
        if (n < 0) return;
        e.preventDefault();
        if (n === f.block.fields.length) {
          f.block.rows.push(f.block.cols.map(() => []));
          f.block.aligns.push([...f.block.aligns[f.block.aligns.length - 1]]);
          drawBlock(f.block);
          changed(f.block);
        }
        const to = f.block.fields[n];
        select(to, 0, A.runsLen(to.runs));
      }
      return;
    }
    if (e.key === 'Backspace' && sel.start === 0 && sel.end === 0) { e.preventDefault(); joinBack(f); }
  });

  function enter(f, sel, soft) {
    const { block: b } = f;
    if ((soft && !b.level) || b.kind === 'table') {
      insertRuns(f, sel.start, sel.end, [{ t: '\n' }]);
      return;
    }
    if (f.item) {
      if (A.isEmpty(f.runs)) {
        if (f.item.level > 1) { indent(f, -1); return; }
        const p = textBlock([], 0, b.align);
        breakOut(f, p);
        select(p.fields[0], 0);
        return;
      }
      const item = { level: f.item.level, ordered: f.item.ordered, runs: A.sliceRuns(f.runs, sel.end) };
      f.item.runs = A.sliceRuns(f.runs, 0, sel.start);
      b.items.splice(b.items.indexOf(f.item) + 1, 0, item);
      redrawList(b, item, 0);
      return;
    }
    const tail = A.sliceRuns(f.runs, sel.end);
    const next = blocks[blocks.indexOf(b) + 1];
    const align = b.level ? '' : b.align; // the next paragraph continues this one's alignment
    if (A.isEmpty(tail) && next && isBlankText(next) && !next.level) { next.align = align; showAlign(next); select(next.fields[0], 0); return; }
    // At the very start, push the box down rather than changing its style.
    if (sel.start === 0 && sel.end === 0 && !A.isEmpty(f.runs)) {
      const p = textBlock();
      blocks.splice(blocks.indexOf(b), 0, p);
      b.el.before(drawBlock(p));
      changed();
      select(f, 0);
      return;
    }
    f.runs = A.sliceRuns(f.runs, 0, sel.start);
    f.draw();
    const p = textBlock(tail, 0, align);
    splice(b, [p], true);
    changed(b, p);
    select(p.fields[0], 0);
  }

  function joinBack(f) {
    const { block: b } = f;
    if (b.kind === 'table') return;
    if (f.item) {
      const at = b.items.indexOf(f.item);
      if (f.item.level > 1) { indent(f, -1); return; }
      if (at > 0) {
        const prev = b.items[at - 1];
        const off = A.runsLen(prev.runs);
        prev.runs = A.normRuns([...prev.runs, ...f.runs]);
        b.items.splice(at, 1);
        redrawList(b, prev, off);
        return;
      }
      const p = textBlock(f.runs, 0, b.align);
      breakOut(f, p);
      select(p.fields[0], 0);
      return;
    }
    const prev = blocks[blocks.indexOf(b) - 1];
    if (b.level && A.isEmpty(f.runs)) { setLevel(0); return; }
    if (!prev) return;
    const pf = prev.fields[prev.fields.length - 1];
    if (pf.raw || prev.kind === 'table') {
      if (A.isEmpty(f.runs) && b !== blocks[blocks.length - 1]) { blocks.splice(blocks.indexOf(b), 1); b.el.remove(); changed(); }
      select(pf, pf.raw ? pf.el.value.length : A.runsLen(pf.runs));
      return;
    }
    const off = A.runsLen(pf.runs);
    const gain = f.runs;
    blocks.splice(blocks.indexOf(b), 1);
    b.el.remove();
    if (A.runsLen(gain)) { pf.runs = A.normRuns([...pf.runs, ...gain]); pf.draw(); changed(prev); } else changed();
    select(pf, off);
  }

  // selectionchange arrives late, so take the exact position before the toolbar acts on it.
  const syncSelection = () => {
    const f = document.activeElement && document.activeElement.field;
    if (f && !f.raw) cur = readSelection(f) || cur;
  };
  root.addEventListener('focusout', (e) => { if (e.target.field && !e.target.field.raw && e.target.isConnected) cur = readSelection(e.target.field) || cur; });
  toolbar.addEventListener('mousedown', syncSelection, true);
  toolbar.addEventListener('change', syncSelection, true);

  // Clicking below the last box starts typing in it.
  document.addEventListener('mousedown', (e) => {
    if ((e.target === root && e.clientY > root.lastElementChild.getBoundingClientRect().bottom) || e.target === document.documentElement) {
      e.preventDefault();
      select(blocks[blocks.length - 1].fields[0], 0);
    }
  });

  document.addEventListener('selectionchange', () => {
    const f = document.activeElement && document.activeElement.field;
    if (!f) return;
    if (f.raw) cur = { field: f, start: f.el.selectionStart, end: f.el.selectionEnd };
    else {
      const sel = readSelection(f);
      if (!sel) return;
      if (pending && cur && (cur.field !== f || cur.start !== sel.start || sel.end !== sel.start)) pending = null;
      cur = sel;
    }
    refreshToolbar();
  });

  window.addEventListener('blur', () => { if (timer) flush(); });
  window.addEventListener('resize', () => blocks.forEach((b) => { if (b.kind === 'raw') fit(b.fields[0].el); }));

  // ------------------------------------------------------------ toolbar

  const icon = (d) => {
    const t = document.createElement('template');
    t.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
    return t.content.firstChild;
  };
  const LINES = '<path d="M6.5 3.5h8M6.5 8h8M6.5 12.5h8"/>';
  const btn = (title, fn, cls, ...kids) => h('button', { type: 'button', title, class: cls, 'aria-label': title, onmousedown: (e) => e.preventDefault(), onclick: fn }, ...kids);

  const ui = {
    style: h('select', { title: 'Text style', 'aria-label': 'Text style' }, ...STYLES.map((s, n) => h('option', { value: n }, s))),
    b: btn('Bold (Ctrl+B)', () => format('b'), 'b', 'B'),
    i: btn('Italic (Ctrl+I)', () => format('i'), 'i', 'I'),
    size: h('select', { title: 'Font size (points)', 'aria-label': 'Font size' }, h('option', { value: '' }, 'Size'), h('option', { value: 'mixed', hidden: '', disabled: '' }, 'Mixed'), ...SIZES.map((s) => h('option', { value: s }, s + ' pt'))),
    ul: btn('Bulleted list', () => setList(false), '', icon('<circle cx="2.8" cy="3.5" r="1" fill="currentColor"/><circle cx="2.8" cy="8" r="1" fill="currentColor"/><circle cx="2.8" cy="12.5" r="1" fill="currentColor"/>' + LINES), 'Bullets'),
    ol: btn('Numbered list', () => setList(true), '', icon('<path d="M2 2.4l1.1-.7v3.6M1.7 10.8c.3-1 2-.9 2 .1 0 .9-2 1.6-2 2.8h2.2" stroke-width="1"/>' + LINES), 'Numbered'),
    left: btn('Align left', () => setAlign(''), '', icon('<path d="M1.5 3h13M1.5 6.3h8M1.5 9.6h13M1.5 12.9h8"/>')),
    center: btn('Align center', () => setAlign('center'), '', icon('<path d="M1.5 3h13M4 6.3h8M1.5 9.6h13M4 12.9h8"/>')),
    right: btn('Align right', () => setAlign('right'), '', icon('<path d="M1.5 3h13M6.5 6.3h8M1.5 9.6h13M6.5 12.9h8"/>')),
    table: btn('Insert table', insertTable, '', icon('<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M1.5 6.2h13M1.5 9.8h13M6 2.5v11M10.3 2.5v11"/>'), 'Table'),
    source: btn('Show AsciiDoc source beside', () => { flush(); vscode.postMessage({ type: 'source' }); }, '', 'Source'),
    preview: btn('Preview the PDF beside, updated as you type', () => { flush(); vscode.postMessage({ type: 'preview' }); }, '', 'Preview'),
    pdf: btn('Export to PDF', () => { flush(); vscode.postMessage({ type: 'pdf' }); }, '', 'Export PDF'),
  };
  const sep = () => h('span', { class: 'sep' });
  toolbar.append(ui.style, sep(), ui.b, ui.i, ui.size, sep(), ui.left, ui.center, ui.right, sep(), ui.ul, ui.ol, ui.table, h('span', { class: 'spacer' }), ui.source, ui.preview, ui.pdf);
  ui.style.addEventListener('change', () => setLevel(+ui.style.value));
  ui.size.addEventListener('change', () => format('s', +ui.size.value || null));

  function refreshToolbar() {
    const f = cur && cur.field;
    const rich = !!f && !f.raw;
    const now = formatNow();
    ui.b.disabled = ui.i.disabled = ui.size.disabled = !rich;
    for (const k of ['left', 'center', 'right']) {
      ui[k].disabled = !rich;
      ui[k].setAttribute('aria-pressed', rich && (alignOf(f) || 'left') === k);
    }
    ui.style.disabled = !rich || f.block.kind === 'table';
    ui.b.setAttribute('aria-pressed', !!now.b);
    ui.i.setAttribute('aria-pressed', !!now.i);
    if (now.s && !SIZES.includes(now.s) && !ui.size.querySelector(`[value="${now.s}"]`)) ui.size.append(h('option', { value: now.s }, now.s + ' pt'));
    const base = BASE_SIZES[(rich && f.block.kind === 'text' && f.block.level) || 0];
    ui.size.options[0].textContent = rich ? `${base} pt (default)` : 'Size';
    ui.size.value = now.mixed ? 'mixed' : now.s || '';
    ui.style.value = rich && f.block.kind === 'text' ? f.block.level : 0;
    ui.ul.setAttribute('aria-pressed', !!(rich && f.item && !f.item.ordered));
    ui.ol.setAttribute('aria-pressed', !!(rich && f.item && f.item.ordered));
  }

  // ------------------------------------------------------------ VS Code

  function load(text) {
    const first = shown === null;
    // After undo or an outside edit, put the caret back where it was.
    const at = cur && document.activeElement && document.activeElement.field
      ? { b: blocks.indexOf(cur.field.block), f: cur.field.block.fields.indexOf(cur.field), start: cur.start, end: cur.end } : null;
    const top = document.documentElement.scrollTop;
    clearTimeout(timer);
    timer = 0;
    shown = text;
    cur = null;
    pending = null;
    const doc = A.open(text);
    lead = doc.lead;
    blocks = doc.blocks;
    drawAll();
    tidyEnd();
    document.documentElement.scrollTop = top;
    if (at) {
      const b = blocks[Math.min(Math.max(at.b, 0), blocks.length - 1)];
      select(b.fields[Math.min(Math.max(at.f, 0), b.fields.length - 1)], at.start, at.end);
    } else if (first && blocks.length === 1) select(blocks[0].fields[0], 0);
    refreshToolbar();
  }

  window.addEventListener('message', ({ data: m }) => {
    if (m.type === 'update') load(m.text);
    if (m.type === 'flush') { if (timer) flush(); vscode.postMessage({ type: 'flushed', id: m.id }); }
  });
  vscode.postMessage({ type: 'ready' });
})();
