'use strict';
const test = require('node:test');
const assert = require('node:assert');
const A = require('../media/asciidoc.js');
const { convert } = require('@asciidoctor/core');

const html = (s) => convert(s, { safe: 'safe', attributes: { showtitle: true } });
const decode = (s) => s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
const edit = (doc) => { doc.blocks.forEach((b) => { b.src = null; }); return doc; };
const squash = (s) => s.replace(/\s+/g, ' ').trim();

const SAMPLE = `= My *Doc*
Jane Doe <jane@example.com>
:toc:
:icons: font

Intro with *bold*, _italic_, *_both_*, un**constr**ained and
a wrapped line. +
Broken here. See https://example.com[the site], \`code *x*\` and {author}.
[.size-18]#Big *bold* text# and [.lead]#role# H~2~O snake_case_name \\*lit*.

[#sec]
== Section one
Glued paragraph.

* one
wrapped
** two
. three
. four
* five

//-

. first
. second
+
----
code * here

more
----

1. a
2. b

NOTE: Watch out.

[source,ruby]
----
puts "hi"

* not a list
----

.A table
[%header,cols="1,2"]
|===
|A |B

|1 \\| 2 |*x*
|3
|4
|===

|===
|H1 |H2

|a |b
|===

[cols="1a,1"]
|===
|* x |y
|===

term:: definition

image::foo.png[]

// comment

====
Example

block
====

Old heading
-----------

'''

last`;

test('unedited documents are written back byte for byte', () => {
  for (const s of [SAMPLE, SAMPLE + '\n', '\n\n' + SAMPLE + '\n\n\n', '', '\n', 'x', '= T\n\n\n\nx\n', '|===', '----\nunclosed', '* a\n+\n', '[x]', '[x]\n']) {
    const d = A.open(s);
    if (d.blocks.length) assert.strictEqual(A.serialize(d), s);
  }
});

test('rewriting every block renders the same document', async () => {
  const same = (h) => squash(h).replace(/&#42;/g, '*');
  const before = same(await html(SAMPLE));
  const out = A.serialize(edit(A.open(SAMPLE)));
  assert.strictEqual(same(await html(out)), before);
});

test('sample is modelled, not dumped as raw source', () => {
  const kinds = A.open(SAMPLE).blocks.map((b) => b.kind + (b.level || ''));
  assert.deepStrictEqual(kinds, ['text1', 'raw', 'text', 'text2', 'text', 'list', 'raw', 'text', 'raw', 'table', 'table', 'raw', 'raw', 'raw', 'raw', 'raw', 'raw', 'raw', 'text']);
});

test('editing one block leaves the others alone', () => {
  const d = A.open(SAMPLE);
  const p = d.blocks[4];
  p.runs = [{ t: 'Changed.' }];
  p.src = null;
  assert.strictEqual(A.serialize(d), SAMPLE.replace('Glued paragraph.', 'Changed.'));
});

test('neighbouring lists stay separate', async () => {
  const list = (ordered) => ({ kind: 'list', items: [{ level: 1, ordered, runs: [{ t: 'x' }] }] });
  const s = A.serialize({ blocks: [list(false), list(false), list(true)] });
  assert.strictEqual((await html(s)).match(/<[uo]l/g).length, 3);
  assert.strictEqual(A.open(s).blocks.length, 3);
});

test('alignment is read, written, and changes nothing else', async () => {
  const src = '[.text-center]\n= T\nBob\n\n[#i.lead.text-right]\npara\n\n[.text-center]\n== H\n\n[.text-center]\n* a\n\n[cols="^2,1"]\n|===\n|x\n>|y\n\n<|1 |2\n|===\n';
  const d = A.open(src);
  assert.deepStrictEqual(d.blocks.map((b) => b.align), ['center', undefined, 'right', 'center', 'center', undefined]);
  assert.deepStrictEqual(d.blocks[2].prefix, ['[#i.lead]']);
  assert.deepStrictEqual(d.blocks[5].aligns, [['center', 'right'], ['', '']]);
  assert.strictEqual(A.serialize(d), src);
  const norm = (h) => squash(h).replace('lead text-right', 'text-right lead');
  assert.strictEqual(norm(await html(A.serialize(edit(d)))), norm(await html(src)));
});

// ---- fuzzing against the real AsciiDoc processor

let seed = +process.env.FUZZ_SEED || 12345;
const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
const pick = (a) => a[rnd(a.length)];
const BITS = ['a', 'foo', 'B2', ' ', ' ', ' ', '*', '_', '#', '`', '+', '^', '~', '**', '__', '##', '++', '{x}', '{', '}', '<<', '>>', '<1>', '[', ']', '[[', ']]',
  '((', '))', '(C)', '|', '|===', '\\', ':', '::', ';;', ';', '&', '&amp;', '&#42;', '.', '1.', 'a.', '-', '=', '==', '//', 'NOTE:', 'link:x[y]', 'image::x[]',
  'include::x[]', '!', '"', ',', '>', '\n', '\n', 'é', 'i)', '* ', '. ', '[.r]', '%', '$', ':x:', '3+', '2a', '----', 'pass:[x]', 'kbd:[x]', '[ ] ', 'a::', ' +'];
const AL = ['', 'center', 'right'];
const randomRuns = (breaks) => {
  const runs = [];
  for (let n = 1 + rnd(4); n--;) {
    let t = '';
    for (let k = 1 + rnd(6); k--;) t += pick(BITS);
    const r = { t: breaks ? t : t.replace(/\n/g, ' ') };
    if (rnd(3) === 0) r.b = true;
    if (rnd(3) === 0) r.i = true;
    if (rnd(4) === 0) r.s = pick([12, 24]);
    runs.push(r);
  }
  return runs;
};
// One entry per visible character: the character and its formatting.
const modelChars = (runs) => runs.flatMap((r) => Array.from(r.t, (c) => [c, !!r.b, !!r.i, r.s || 0]));
function htmlChars(h) {
  const out = [];
  const st = { b: 0, i: 0, s: [] };
  h.replace(/<br>\n?/g, '\n').replace(/<(\/?)(\w+)([^>]*)>|&[#\w]+;|[^]/gu, (m, close, tag, attrs) => {
    if (!tag) { out.push([m.length > 1 ? decode(m) : m, st.b > 0, st.i > 0, st.s[st.s.length - 1] || 0]); return ''; }
    const d = close ? -1 : 1;
    if (tag === 'strong') st.b += d;
    else if (tag === 'em') st.i += d;
    else if (tag === 'span' && close) st.s.pop();
    else if (tag === 'span') st.s.push(+/size-(\d+)/.exec(attrs)[1]);
    else out.push(['unexpected ' + m, false, false, 0]);
    return '';
  });
  return out;
}
// Whitespace formatting is invisible; runs of whitespace collapse.
const canon = (chars) => {
  const out = [];
  for (let [c, b, i, s] of chars) {
    if (c === '\u2026') { for (let k = 3; k--;) out.push('.' + (b ? 'b' : '') + (i ? 'i' : '') + (s || '')); continue; }
    if (c === '\u200b') continue; // Asciidoctor adds one after an ellipsis
    if (/\s/.test(c)) {
      const l = out[out.length - 1];
      if (l && (l === ' ' || l === '\n')) { if (c === '\n' && l === ' ') out[out.length - 1] = '\n'; else if (c === '\n') out.push('\n'); } else out.push(c === '\n' ? '\n' : ' ');
    } else out.push(c + (b ? 'b' : '') + (i ? 'i' : '') + (s || ''));
  }
  while (/^\s$/.test(out[0] || '')) out.shift();
  while (/^\s$/.test(out[out.length - 1] || '')) out.pop();
  return out.join('|');
};

for (const where of ['paragraph', 'heading', 'list', 'table']) {
  test(`typed text survives as typed (${where})`, async () => {
    for (let n = 0; n < 6000; n++) {
      const runs = randomRuns(where !== 'heading');
      const want = canon(modelChars(runs));
      if (!want) continue;
      const block = where === 'list' ? { kind: 'list', items: [{ level: 1, ordered: !!rnd(2), runs }, { level: 2, ordered: true, runs: [{ t: 'zz' }] }] }
        : where === 'table' ? { kind: 'table', header: false, cols: [1, 1], rows: [[runs, [{ t: 'zz' }]], [[], runs]], aligns: [[pick(AL), pick(AL)], [pick(AL), pick(AL)]] }
        : { kind: 'text', level: where === 'heading' ? 2 : 0, runs };
      const src = A.serialize({ blocks: [block] });
      const ctx = JSON.stringify({ runs, src });
      const h = await html(src);
      const re = { paragraph: /^<div class="paragraph">\n<p>([^]*)<\/p>\n<\/div>$/, heading: /^<div class="sect1">\n<h2 id="[^"]*">([^]*)<\/h2>/,
        list: /<li>\n<p>([^]*?)<\/p>\n<div class="olist/, table: /<td[^>]*><p class="tableblock">([^]*?)<\/p><\/td>\n<td[^>]*><p class="tableblock">zz</ }[where];
      const m = re.exec(h);
      assert.ok(m, 'structure broken: ' + ctx + '\n' + h);
      assert.strictEqual(canon(htmlChars(m[1])), want, ctx + '\n' + h);
      const back = A.open(src).blocks;
      assert.strictEqual(back.length, 1, 'reopen split: ' + ctx);
      if (where === 'table') assert.deepStrictEqual(back[0].aligns, block.aligns, ctx);
      const got = back[0].kind === 'list' ? back[0].items[0].runs : back[0].kind === 'table' ? back[0].rows[0][0] : back[0].runs;
      assert.ok(got && got.every((r) => r.raw === undefined), 'reopen: ' + ctx + JSON.stringify(back));
      assert.strictEqual(canon(modelChars(got)), want, 'reopen: ' + ctx);
    }
  });
}
