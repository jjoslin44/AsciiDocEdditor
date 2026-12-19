// AsciiDoc <-> visual block model. Used by the webview and by the tests.
//
// Inline content is a list of runs:
//   { t: 'text', b?: true, i?: true, s?: 14 }   text ("\n" is a hard line break)
//   { raw: '`code`', b?, i?, s? }               AsciiDoc kept verbatim
// Blocks:
//   { kind: 'text',  level, runs, prefix }      level 0 = paragraph, 1 = document title, 2..6 = headings
//   { kind: 'list',  items: [{ level, ordered, runs }], prefix }
//   { kind: 'table', header, cols, rows: [[runs]], prefix }
//     aligns: [['', 'center', 'right']]          per cell, same shape as rows
// Text and list blocks also have `align`: '' (left), 'center' or 'right'.
//   { kind: 'raw',   text }                     anything the visual editor doesn't model
// A parsed block also has `src` (its exact source) and `gap` (the text up to the next block).
// Clearing `src` marks a block as edited; blocks that still have it are written back unchanged.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AsciiDoc = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------- runs

  const runLen = (r) => (r.raw !== undefined ? 1 : r.t.length);
  const runsLen = (runs) => runs.reduce((n, r) => n + runLen(r), 0);
  const sameFmt = (a, b) => !!a.b === !!b.b && !!a.i === !!b.i && (a.s || 0) === (b.s || 0);
  const isEmpty = (runs) => runs.every((r) => r.raw === undefined && !r.t.trim());

  function normRuns(runs) {
    const out = [];
    for (const r of runs) {
      if (r.raw === undefined && !r.t) continue;
      const last = out[out.length - 1];
      if (last && last.raw === undefined && r.raw === undefined && sameFmt(last, r)) last.t += r.t;
      else out.push({ ...r });
    }
    return out;
  }

  function sliceRuns(runs, from, to = Infinity) {
    const out = [];
    let pos = 0;
    for (const r of runs) {
      const a = Math.max(from - pos, 0);
      const b = Math.min(to - pos, runLen(r));
      if (b > a) out.push(r.raw !== undefined ? { ...r } : { ...r, t: r.t.slice(a, b) });
      pos += runLen(r);
    }
    return out;
  }

  function formatRuns(runs, from, to, prop, value) {
    const mid = sliceRuns(runs, from, to).map((r) => {
      const c = { ...r };
      if (value) c[prop] = value;
      else delete c[prop];
      return c;
    });
    return normRuns([...sliceRuns(runs, 0, from), ...mid, ...sliceRuns(runs, to)]);
  }

  function splitLines(runs) {
    const lines = [[]];
    for (const r of runs) {
      if (r.raw !== undefined) { lines[lines.length - 1].push(r); continue; }
      r.t.split('\n').forEach((t, n) => {
        if (n) lines.push([]);
        if (t) lines[lines.length - 1].push({ ...r, t });
      });
    }
    return lines;
  }

  // ---------------------------------------------------------------- inline parsing

  // Syntax that is shown as a verbatim chip. `c` = only valid at a word boundary.
  const ATOMS = [
    { re: /\+\+\+[^]+?\+\+\+/y },
    { re: /\+\+[^]+?\+\+/y },
    { re: /\+(?:\S|\S[^]*?\S)\+(?![\p{L}\p{M}\p{N}_])/uy, c: 1 },
    { re: /(?:\[[^\]\[]+\])?``[^]+?``/y },
    { re: /(?:\[[^\]\[]+\])?`(?:\S|\S[^]*?\S)`(?![\p{L}\p{M}\p{N}_])/uy, c: 1 },
    { re: /\{(?:[\w][\w-]*|(?:set|counter2?):[^}]+)\}/y },
    { re: /<<[^<>]+>>/y },
    { re: /\[\[[^\]]+\]\]/y },
    { re: /\(\(\(?[^()]+\)\)\)?/y },
    { re: /\b(?:https?|ftp|irc):\/\/[^\s\[\]<>]+\[(?:\\\]|[^\]])*\]/y },
    { re: /\b(?:link|xref|mailto|image|icon|anchor|footnoteref|footnote|pass|stem|latexmath|asciimath|kbd|btn|menu|indexterm2?):[^\s\[\]:]*\[(?:\\\]|[^\]])*\]/y },
    { re: /\^\S+?\^/y },
    { re: /~\S+?~/y },
    { re: /\[(?!\.size-\d+\])[^\]\[]+\](?:\*\*[^]+?\*\*|__[^]+?__|##[^]+?##)/y },
    { re: /\[(?!\.size-\d+\])[^\]\[]+\](?:\*\S(?:[^]*?\S)?\*|_\S(?:[^]*?\S)?_|#\S(?:[^]*?\S)?#)(?![\p{L}\p{M}\p{N}_])/uy, c: 1 },
    { re: /##[^]+?##/y },
    { re: /#(?:\S|\S[^]*?\S)#(?![\p{L}\p{M}\p{N}_])/uy, c: 1 },
    { re: /&[a-zA-Z]+\d*;|&#x[0-9a-fA-F]+;/y },
  ];
  const FORMATS = [
    { re: /\*\*([^]+?)\*\*/y, f: () => ({ b: true }) },
    { re: /\*(\S|\S[^]*?\S)\*(?![\p{L}\p{M}\p{N}_])/uy, f: () => ({ b: true }), c: 1 },
    { re: /__([^]+?)__/y, f: () => ({ i: true }) },
    { re: /_(\S|\S[^]*?\S)_(?![\p{L}\p{M}\p{N}_])/uy, f: () => ({ i: true }), c: 1 },
    { re: /\[\.size-(\d+)\]##([^]+?)##/y, f: (m) => ({ s: +m[1] }), g: 2 },
    { re: /\[\.size-(\d+)\]#(\S|\S[^]*?\S)#(?![\p{L}\p{M}\p{N}_])/uy, f: (m) => ({ s: +m[1] }), g: 2, c: 1 },
  ];

  function matchAt(list, s, pos) {
    const prev = pos ? s[pos - 1] : '';
    for (const p of list) {
      if (p.c && /[\p{L}\p{M}\p{N}_&;:}]/u.test(prev)) continue;
      p.re.lastIndex = pos;
      const m = p.re.exec(s);
      if (m) return { p, m };
    }
    return null;
  }

  // AsciiDoc's typographic shorthand is shown as the character it produces.
  const SMART = [
    [/\((C|R|TM)\)/y, (m) => ({ C: '\u00a9', R: '\u00ae', TM: '\u2122' })[m[1]]],
    [/->/y, () => '\u2192'], [/=>/y, () => '\u21d2'], [/<-/y, () => '\u2190'], [/<=/y, () => '\u21d0'],
    [/(?<=\w)--(?=\w)|(?<=^|\s)--(?=\s|$)/y, () => '\u2014'],
  ];

  function parseRuns(s, fmt, out) {
    let text = '';
    const flush = () => { if (text) out.push({ t: text, ...fmt }); text = ''; };
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        // "\*not bold*": the backslash only counts when it really escapes something.
        const hit = matchAt(FORMATS, s, i + 1) || matchAt(ATOMS, s, i + 1);
        if (hit) { text += hit.m[0]; i += 1 + hit.m[0].length; continue; }
      }
      const num = /&#(\d{2,6});/y;
      num.lastIndex = i;
      const ent = ch === '&' && num.exec(s);
      if (ent && +ent[1] <= 0x10ffff) { text += String.fromCodePoint(+ent[1]); i += ent[0].length; continue; }
      const f = /[*_\[]/.test(ch) && matchAt(FORMATS, s, i);
      if (f) {
        flush();
        parseRuns(f.m[f.p.g || 1], { ...fmt, ...f.p.f(f.m) }, out);
        i += f.m[0].length;
        continue;
      }
      const a = matchAt(ATOMS, s, i);
      if (a) { flush(); out.push({ raw: a.m[0], ...fmt }); i += a.m[0].length; continue; }
      const sm = SMART.find(([re]) => { re.lastIndex = i; return re.test(s); });
      if (sm) {
        sm[0].lastIndex = i;
        const m = sm[0].exec(s);
        text += sm[1](m);
        i += m[0].length;
        continue;
      }
      text += ch;
      i++;
    }
    flush();
  }

  // `source` may span lines: " +" at the end of a line is a break, other newlines are just wrapping.
  function parseInline(source) {
    const s = source.split('\n')
      .map((l) => l.trim())
      .map((l, n, all) => {
        if (l.startsWith('{empty} [')) l = l.slice(8);
        if (n === all.length - 1) return l === '{empty}' ? '' : l;
        if (l === '{empty} +') return '\n';
        return / \+$/.test(l) ? l.slice(0, -2).trimEnd() + '\n' : l + ' ';
      })
      .join('');
    const out = [];
    const adm = /^(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION):(?= )/.exec(s);
    if (adm) out.push({ raw: adm[0] });
    parseRuns(adm ? s.slice(adm[0].length) : s, {}, out);
    return normRuns(out);
  }

  // ---------------------------------------------------------------- inline writing

  const ent = (c) => '&#' + c.codePointAt(0) + ';';
  const entAll = (s) => Array.from(s, ent).join('');

  // Escape characters in literal text that AsciiDoc would otherwise treat as markup.
  // Harmless ones (snake_case, 2 * 3, a lone asterisk) are left readable.
  function escapeText(t, used) {
    let out = '';
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      const p = t[i - 1] || '';
      const n = t[i + 1] || '';
      let esc = false;
      if ('*_#`+^~'.includes(c)) {
        const inWord = /[a-zA-Z0-9]/.test(p) && /[a-zA-Z0-9]/.test(n);
        const alone = p === ' ' && n === ' ' && t.slice(0, i).trim() && t.slice(i + 1).trim();
        esc = used[c] > 1 && !((inWord || alone) && c !== '^' && c !== '~');
        if (c === '+' && p === ' ' && (n === '' || n === '\n')) esc = true;
      } else if (c === '&') esc = /^&#?\w+;/.test(t.slice(i));
      else if (c === '{') esc = /^\{[\w][^}\n]*\}/.test(t.slice(i));
      else if (c === '<') esc = /[<\-=]/.test(n) || p === '<';
      else if (c === '>') esc = p === '-' || p === '=';
      else if (c === '-') esc = n === '-' && /^(?:\w?--(?:\w|$)|\s?--(?:\s|$))/.test(p + t.slice(i, i + 3));
      else if (c === '(') esc = n === '(' || p === '(' || /^\((?:C|R|TM)\)/.test(t.slice(i));
      else if (c === '[') esc = n === '[' || p === '[' || used.macro;
      else if (c === '\\') esc = !/[a-zA-Z0-9\s]/.test(n || '*') || /^\\\w+:/.test(t.slice(i));
      out += esc ? ent(c) : c;
    }
    return out;
  }

  const WRAPS = [
    { key: 's', mark: '#', open: (v) => `[.size-${v}]` },
    { key: 'b', mark: '*', open: () => '' },
    { key: 'i', mark: '_', open: () => '' },
  ];

  function writeGroup(runs, depth, used, before, after) {
    if (depth === WRAPS.length) {
      return runs.map((r) => (r.raw !== undefined ? r.raw : escapeText(r.t, used))).join('');
    }
    const { key, mark, open } = WRAPS[depth];
    const groups = [];
    for (const r of runs) {
      const last = groups[groups.length - 1];
      if (last && (last.v || 0) === (r[key] || 0)) last.runs.push(r);
      else groups.push({ v: r[key], runs: [r] });
    }
    // Right to left, so each group knows what will follow it.
    let out = '';
    for (let g = groups.length - 1; g >= 0; g--) {
      const { v, runs: rs } = groups[g];
      const next = out ? String.fromCodePoint(out.codePointAt(0)) : after;
      const prevGroup = groups[g - 1];
      let prev = before;
      if (prevGroup) {
        const lastRun = prevGroup.runs[prevGroup.runs.length - 1];
        const deeper = WRAPS.slice(depth).find((w) => lastRun[w.key]);
        prev = deeper ? deeper.mark
          : lastRun.raw !== undefined ? lastRun.raw.slice(-1)
          : escapeText(lastRun.t, used).slice(-1);
      }
      if (!v) {
        let s = writeGroup(rs, depth + 1, used, prev, next);
        // "[x]" right before markup would be read as that markup's attributes.
        if (out && /^[*_#`\[]/.test(out) && s.endsWith(']') && rs[rs.length - 1].raw === undefined) {
          s = s.slice(0, -1) + ent(']');
        }
        // "link:x" right before "[.size-N]" would be read as a macro.
        if (out[0] === '[' && rs[rs.length - 1].raw === undefined) s = s.replace(/:(?=\S*$)/g, ent);
        out = s + out;
        continue;
      }
      // Whitespace at the edges goes outside the marks: "*bold *x" isn't valid AsciiDoc.
      const [, lead, inner, trail] = /^(\s*)([^]*?)(\s*)$/.exec(writeGroup(rs, depth + 1, used, mark, mark));
      if (!inner) { out = lead + trail + out; continue; }
      const bare = inner.replace(/&#\d+;/g, '');
      const tight = (lead || prev === '' || (/[\s("'#*,\-]/.test(prev) && prev !== mark)) && (trail || !/[\p{L}\p{M}\p{N}_]/u.test(next)) && !bare.includes(mark);
      const m = tight ? mark : mark + mark;
      out = lead + open(v) + m + inner + m + trail + out;
    }
    return out;
  }

  const cleanRuns = (runs) => normRuns(runs.map((r) => (r.raw !== undefined ? r
    : { ...r, t: r.t.replace(/[\u00a0\t]/g, ' ').replace(/[\u200b\ufeff\r]/g, '') })));

  const guardTerms = (l) => l.replace(/;;(?=\s|$)/g, ';' + ent(';')).replace(/:{2,4}(?=\s|$)/g, entAll);

  // Stop a line of ordinary text from being read as a list item, heading, delimiter, etc.
  function guardLine(l) {
    l = l.replace(/^([\w-]+)(::)(?=\S*(?:\[|&#91;))/, (_, a, b) => a + entAll(b));
    const first = /^(?:[.:\[•]|-(?=[-\s]|$)|\*+(?=[\s*]|$)|=+(?=\s|$)|={2,}|#+(?=\s|$)|\/\/|\|===|[,!]===|\+(?=\+|\s|$)|<(?=[\d.]+>|<<)|>(?=\s|$)|'''|```|~~|\^\^|__)/;
    if (first.test(l)) return ent(l[0]) + l.slice(1);
    return l.replace(/^(\d+|[A-Za-z]|[ivxIVX]+)([.)])(?=\s|$)/, (_, a, b) => a + ent(b))
      .replace(/^(NOTE|TIP|IMPORTANT|WARNING|CAUTION):(?=\s|$)/, (_, a) => a + ent(':'));
  }

  function writeInline(runs, { breaks = true } = {}) {
    let rs = cleanRuns(runs);
    if (!breaks) rs = rs.map((r) => (r.raw !== undefined ? r : { ...r, t: r.t.replace(/\n/g, ' ') }));
    const used = { '*': 0, _: 0, '#': 0, '`': 0, '+': 0, '^': 0, '~': 0 };
    // "name:target[" is a macro or link, even when formatting sits in between.
    used.macro = rs.some((r) => r.raw === undefined && /[\w-]:\S/.test(r.t + (r === rs[rs.length - 1] ? '' : 'x')));
    for (const r of rs) {
      for (const c of r.raw !== undefined ? r.raw : r.t) if (c in used) used[c] += r.raw !== undefined ? 2 : 1;
      if (r.b) used['*'] += 2;
      if (r.i) used._ += 2;
      if (r.s) used['#'] += 2;
    }
    const startsRaw = rs.length && rs[0].raw !== undefined;
    const lines = writeGroup(rs, 0, used, '', '').split('\n').map((l) => guardTerms(l.replace(/ {2,}/g, ' ').trim()));
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    while (lines.length && !lines[0]) lines.shift();
    const markup = /^(?:\[\.size-\d+\]#|\*\*?[^\s*]|__?[^\s_])/;
    return lines
      .map((l, n) => (!l ? '{empty}' : (n === 0 && startsRaw) || markup.test(l) ? l : guardLine(l)))
      // A line that starts with "[" and ends with "]" would be taken as block attributes.
      .map((l) => (/^\[.*\]$/.test(l) ? '{empty} ' + l : l))
      .join(' +\n');
  }

  // ---------------------------------------------------------------- blocks

  const LIST_RE = /^\s*(\*{1,5}|-|\.{1,5}|\d+\.)\s+(\S.*)$/;
  const OTHER_LIST_RE = /^\s*(?:\*{6,}|\.{6,}|[a-zA-Z]\.|[ivxIVX]+\)|•|<(?:\d+|\.)>)\s+\S/;
  const DESC_RE = /^\s*\S.*?(?:::{1,3}|;;)(?:\s|$)/;
  const DELIM_RE = /^(?:-{4,}|\.{4,}|={4,}|\*{4,}|_{4,}|\+{4,}|\/{4,}|--|```.*|~~~~+|[|,:!]===+)$/;
  const ATTR_RE = /^\[(?:[^\[\]].*|\[[^\]]+\])?\]$/;
  const TITLE_RE = /^\.[^\s.].*$/;
  const HEAD_RE = /^(={1,6})\s+(\S.*)$/;
  const PREPROC_RE = /^\\?(?:include|ifdef|ifndef|ifeval|endif)::/;
  const SINGLE_RE = /^(?:\/\/(?!\/\/)|:!?[\w][\w-]*!?:(?:\s|$)|[a-z]\w*::\S*\[.*\]$|'''$|<<<$|---$|\*\*\*$)/;
  const isBlank = (l) => !l.trim();

  // "[.text-center]" becomes `align`; everything else in front of a block stays in `prefix`.
  function takeAlign(lines) {
    let align = '';
    const prefix = [];
    for (const l of lines) {
      const m = /^\[((?:[.#%][\w-]+)+)(?=[\],])/.exec(l);
      const rest = m && m[1].replace(/\.text-(left|center|right)(?![\w-])/g, (_, a) => { align = a === 'left' ? '' : a; return ''; });
      const out = m ? '[' + rest + l.slice(1 + m[1].length) : l;
      if (out.trimEnd() !== '[]' || l === out) prefix.push(out);
    }
    return { align, prefix };
  }

  function parse(source) {
    const L = source.replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    let i = 0;
    const blanks = () => { const s = i; while (i < L.length && isBlank(L[i])) i++; return i - s; };
    const text = (a, b) => L.slice(a, b).join('\n');
    const closeDelim = (at) => {
      const d = L[at].startsWith('```') ? '```' : L[at].trimEnd();
      let j = at + 1;
      while (j < L.length && L[j].trimEnd() !== d) j++;
      return Math.min(j + 1, L.length);
    };

    const leadLines = blanks();
    const lead = leadLines ? (i < L.length ? '\n'.repeat(leadLines) : '') : '';

    while (i < L.length) {
      const start = i;
      const block = next();
      block.src = text(start, i);
      const end = i;
      blanks();
      // i is at the next block, or past the end of the file.
      block.gap = i < L.length ? '\n' + L.slice(end, i).map((l) => l + '\n').join('') : end < L.length ? '\n' + text(end, L.length) : '';
      blocks.push(block);
    }
    return { lead, blocks };

    function raw(from, to) { i = to; return { kind: 'raw', text: text(from, to) }; }

    function next() {
      const start = i;
      // Document header lines (author, revision, attributes) directly under the title.
      const prevBlock = blocks[blocks.length - 1];
      if (prevBlock && prevBlock.kind === 'text' && prevBlock.level === 1 && prevBlock.gap === '\n') {
        let j = i;
        while (j < L.length && !isBlank(L[j])) j++;
        return raw(start, j);
      }
      let j = i;
      while (j < L.length && (ATTR_RE.test(L[j].trimEnd()) || TITLE_RE.test(L[j]))) j++;
      if (j > start && (j >= L.length || isBlank(L[j]))) return raw(start, j);
      const prefix = L.slice(start, j);
      const line = L[j];
      const head = HEAD_RE.exec(line);
      if (head) {
        i = j + 1;
        const body = head[2].trimEnd().replace(new RegExp(`\\s+${head[1]}$`), '');
        return { kind: 'text', level: head[1].length, runs: parseInline(body), ...takeAlign(prefix) };
      }
      if (line.trimEnd() === '|===') {
        const end = closeDelim(j);
        const t = parseTable(prefix, L.slice(j + 1, end - 1));
        if (!t || L[end - 1].trimEnd() !== '|===' || end - 1 === j) return raw(start, end);
        i = end;
        return t;
      }
      if (DELIM_RE.test(line.trimEnd())) return raw(start, closeDelim(j));
      if (SINGLE_RE.test(line) || PREPROC_RE.test(line)) {
        let k = j + 1;
        if (j === start) while (k < L.length && (SINGLE_RE.test(L[k]) || PREPROC_RE.test(L[k]))) k++;
        return raw(start, k);
      }
      const simplePrefix = prefix.every((p) => TITLE_RE.test(p) || /^\[(?:[.#%][^,=]*|\[.*\])\]$/.test(p.trimEnd())) &&
        !prefix.some((p) => /hardbreaks/.test(p));
      if (LIST_RE.test(line) || OTHER_LIST_RE.test(line)) {
        const r = scanList(j);
        if (!r.items || !simplePrefix) return raw(start, r.end);
        i = r.end;
        return { kind: 'list', items: r.items, ...takeAlign(prefix) };
      }
      // Paragraph
      let k = j;
      while (k < L.length && !isBlank(L[k]) && (k === j || !(ATTR_RE.test(L[k].trimEnd()) || DELIM_RE.test(L[k].trimEnd())))) k++;
      const lines = L.slice(j, k);
      const odd = /^\s/.test(line) || /^#{1,6}\s/.test(line) || /^>\s/.test(line) || DESC_RE.test(line) || !simplePrefix ||
        lines.some((l) => /^\/\//.test(l) || PREPROC_RE.test(l) || /^\+$/.test(l.trimEnd())) ||
        (lines.length > 1 && (/^(?:=+|-+|~+|\^+|\++)$/.test(lines[1].trimEnd()) || /^-- /.test(lines[lines.length - 1])));
      if (odd) {
        // "Title" over "-----" is an old-style heading, not the start of a listing.
        return raw(start, k);
      }
      if (lines.length === 1 && k < L.length && /^([-=~^+])\1+$/.test(L[k].trimEnd()) &&
        Math.abs(L[k].trimEnd().length - line.trimEnd().length) <= 1) return raw(start, k + 1);
      i = k;
      return { kind: 'text', level: 0, runs: parseInline(lines.join('\n')), ...takeAlign(prefix) };
    }

    function scanList(from) {
      let ok = true;
      const items = [];
      let stack = []; // [{ key, n }]
      let j = from;
      while (j < L.length) {
        const l = L[j];
        if (isBlank(l)) {
          let k = j;
          while (k < L.length && isBlank(L[k])) k++;
          if (k < L.length && (LIST_RE.test(L[k]) || OTHER_LIST_RE.test(L[k]))) { j = k; continue; }
          if (k < L.length && (/^\s/.test(L[k]) || L[k].trimEnd() === '+')) { ok = false; j = k + 1; continue; }
          break;
        }
        const m = LIST_RE.exec(l);
        if (m) {
          const num = /^\d+\.$/.test(m[1]);
          const key = num ? 'n' : m[1];
          const at = stack.findIndex((x) => x.key === key);
          if (at >= 0) stack = stack.slice(0, at + 1);
          else stack.push({ key, n: 0 });
          const top = stack[stack.length - 1];
          top.n++;
          if (num && parseInt(m[1], 10) !== top.n) ok = false;
          if (stack.length > 5 || /^\[[ x*]\]\s/.test(m[2]) || DESC_RE.test(m[2])) ok = false;
          items.push({ level: stack.length, ordered: num || m[1][0] === '.', lines: [m[2]] });
          j++;
          continue;
        }
        if (l.trimEnd() === '+') {
          ok = false;
          j++;
          while (j < L.length && (ATTR_RE.test(L[j].trimEnd()) || TITLE_RE.test(L[j]))) j++;
          if (j < L.length && DELIM_RE.test(L[j].trimEnd())) j = closeDelim(j);
          continue;
        }
        if (DELIM_RE.test(l.trimEnd()) || ATTR_RE.test(l.trimEnd())) break;
        if (OTHER_LIST_RE.test(l) || DESC_RE.test(l) || /^\/\//.test(l) || PREPROC_RE.test(l)) ok = false;
        else if (items.length) items[items.length - 1].lines.push(l);
        j++;
      }
      while (j > from && isBlank(L[j - 1])) j--;
      return { end: j, items: ok ? items.map((x) => ({ level: x.level, ordered: x.ordered, runs: parseInline(x.lines.join('\n')) })) : null };
    }
  }

  const HALIGN = { '<': '', '^': 'center', '>': 'right' };
  const HMARK = { '': '', center: '^', right: '>' };

  function parseTable(prefix, body) {
    let cols = null;
    let colAligns = [];
    let header = null;
    const keep = [];
    for (const p of prefix) {
      if (TITLE_RE.test(p) || /^\[\[.*\]\]$/.test(p)) { keep.push(p); continue; }
      let a = p.trim().slice(1, -1).trim();
      const pct = /^%([\w%]+)\s*(?:,|$)/.exec(a);
      if (pct) { if (pct[1] !== 'header') return null; header = true; a = a.slice(pct[0].length); }
      a = a.replace(/\s*(\w+)\s*=\s*(?:"([^"]*)"|([^,"]*))\s*(?:,|$)/g, (all, k, q, u) => {
        const v = (q !== undefined ? q : u).trim();
        if (k === 'options' || k === 'opts') { if (v === 'header') { header = true; return ''; } return all; }
        if (k === 'cols') {
          const rep = /^(\d+)\*$/.exec(v);
          if (rep) cols = Array(+rep[1]).fill(1);
          else if (/^(?:[<^>]\d*|\d+)(?:\s*,\s*(?:[<^>]\d*|\d+))*$/.test(v)) {
            const specs = v.split(',').map((x) => x.trim());
            cols = specs.map((x) => Number(x.replace(/^[<^>]/, '') || 1));
            colAligns = specs.map((x) => HALIGN[x[0]] || '');
          }
          else return all;
          return '';
        }
        return all;
      });
      if (a.trim()) return null;
    }
    if (body.some((l) => /^\/\//.test(l) || PREPROC_RE.test(l))) return null;
    const first = body.findIndex((l) => !isBlank(l));
    if (first < 0 || !/^\s*[<^>]?\|/.test(body[first])) return null;
    const cells = [];
    const marks = []; // alignment given on the cell itself
    const perLine = body.map((l) => {
      let n = 0;
      let buf = '';
      for (let i = 0; i < l.length; i++) {
        if (l[i] === '\\' && l[i + 1] === '|') { buf += '|'; i++; continue; }
        if (l[i] !== '|') { buf += l[i]; continue; }
        const mark = /(?:^|\s)([<^>])$/.exec(buf);
        if (mark) buf = buf.slice(0, -1);
        else if (/(?:^|\s)(?:[\d.]+[*+])?[<^>.]*[a-z]?$/.test(buf) && /\S$/.test(buf)) return NaN; // cell specifier
        if (cells.length) cells[cells.length - 1] += buf;
        cells.push('');
        marks.push(mark ? HALIGN[mark[1]] : null);
        buf = '';
        n++;
      }
      if (cells.length) cells[cells.length - 1] += buf + '\n';
      return n;
    });
    if (perLine.some(Number.isNaN)) return null;
    if (!cols) cols = Array(perLine[first]).fill(1);
    if (cells.length % cols.length) return null;
    if (header === null) header = first === 0 && perLine[0] === cols.length && cells.length > cols.length && body.length > 1 && isBlank(body[1]);
    const rows = [];
    const aligns = [];
    for (let c = 0; c < cells.length; c++) {
      const t = cells[c].trim();
      if (/\n\s*\n/.test(t)) return null;
      if (c % cols.length === 0) { rows.push([]); aligns.push([]); }
      rows[rows.length - 1].push(parseInline(t));
      aligns[aligns.length - 1].push(marks[c] !== null ? marks[c] : colAligns[c % cols.length] || '');
    }
    return { kind: 'table', header, cols, rows, aligns, prefix: keep };
  }

  // ---------------------------------------------------------------- writing

  function blockIsEmpty(b) {
    if (b.kind === 'text') return isEmpty(b.runs);
    if (b.kind === 'raw') return !b.text.trim();
    if (b.kind === 'list') return b.items.every((it) => isEmpty(it.runs));
    return false;
  }

  // How many lists of the same type an item sits in, itself included. This sets the marker
  // length, and for numbered lists the numbering style (1. / a. / i. / A. / I.).
  function markerDepth(items, n) {
    let depth = 1;
    let level = items[n].level;
    for (let k = n - 1; k >= 0 && level > 1; k--) {
      if (items[k].level >= level) continue;
      level = items[k].level;
      if (items[k].ordered === items[n].ordered) depth++;
    }
    return depth;
  }

  function writeBlock(b) {
    const pre = [...(b.align ? [`[.text-${b.align}]`] : []), ...(b.prefix || [])].map((l) => l + '\n').join('');
    if (b.kind === 'raw') return b.text.replace(/^\n+|\s+$/g, '');
    if (b.kind === 'text') {
      if (!b.level) return pre + writeInline(b.runs);
      const body = writeInline(b.runs, { breaks: false }).replace(/(\s)(=+)$/, (_, a, e) => a + entAll(e));
      return pre + '='.repeat(b.level) + ' ' + body;
    }
    if (b.kind === 'list') {
      return pre + b.items
        .map((it, n) => (it.ordered ? '.' : '*').repeat(markerDepth(b.items, n)) + ' ' + (writeInline(it.runs) || '{empty}'))
        .join('\n');
    }
    const at = (r, c) => (b.aligns && b.aligns[r] && b.aligns[r][c]) || '';
    // A column aligned throughout says so once, in cols; otherwise each cell carries its own mark.
    const whole = b.cols.map((_, c) => (b.rows.every((_r, r) => at(r, c) === at(0, c)) ? at(0, c) : ''));
    const cell = (runs, r, c) => (whole[c] ? '' : HMARK[at(r, c)]) + '|' + writeInline(runs).replace(/\|/g, '\\|');
    return pre + `[${b.header ? '%header,' : ''}cols="${b.cols.map((w, c) => HMARK[whole[c]] + w).join(',')}"]\n|===\n` +
      b.rows.map((row, r) => row.map((runs, c) => cell(runs, r, c)).join('\n')).join('\n\n') + '\n|===';
  }

  const shape = (b) => b.kind + (b.kind === 'text' ? b.level : '');
  const startsList = (s) => /^(?:(?:\[.*\]|\.[^\s.].*)\n)*\s*(?:\*+|-|\.+|\d+\.|[a-zA-Z]\.)\s/.test(s);

  // Remember what followed each block, so original spacing is reused only where it still applies.
  function link(blocks) {
    blocks.forEach((b, n) => {
      b.wasShape = shape(b);
      b.wasNext = blocks[n + 1] || null;
    });
    return blocks;
  }

  function serialize({ lead = '', blocks }) {
    const bs = blocks.filter((b) => b.src || !blockIsEmpty(b));
    let out = lead;
    bs.forEach((b, n) => {
      const src = b.src || writeBlock(b);
      const nx = bs[n + 1] || null;
      out += src;
      const same = b.gap !== undefined && b.wasNext === nx && b.wasShape === shape(b);
      if (!nx) out += same ? b.gap : '\n';
      else if (same && nx.wasShape === shape(nx)) out += b.gap;
      else {
        // Without a separator, AsciiDoc joins neighbouring lists into one.
        out += startsList(src) && startsList(nx.src || writeBlock(nx)) ? '\n\n//-\n\n' : '\n\n';
      }
    });
    return out;
  }

  function open(source) {
    const doc = parse(source);
    // A "//-" line between two lists is our separator, not content.
    const bs = doc.blocks;
    for (let n = bs.length - 2; n > 0; n--) {
      if (bs[n].kind === 'raw' && bs[n].src === '//-' && startsList(bs[n - 1].src) && startsList(bs[n + 1].src)) {
        bs[n - 1].gap += bs[n].src + bs[n].gap;
        bs.splice(n, 1);
      }
    }
    link(bs);
    return doc;
  }

  return { open, serialize, parseInline, writeInline, writeBlock, blockIsEmpty, markerDepth, isEmpty, runLen, runsLen, normRuns, sliceRuns, formatRuns, splitLines, sameFmt };
});
