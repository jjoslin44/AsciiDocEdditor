'use strict';
// Drives the editor page in headless Chrome with a stand-in for VS Code.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const puppeteer = require('puppeteer-core');
const { findBrowser, toPdf } = require('../src/pdf');

const media = path.join(__dirname, '..', 'media');
let browser;
test.before(async () => { browser = await puppeteer.launch({ executablePath: findBrowser(), headless: true }); });
test.after(() => browser.close());

async function editor(text = '') {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e));
  await page.setViewport({ width: 1000, height: 900 });
  await page.setContent('<!DOCTYPE html><body><div id="toolbar"></div><main id="doc"></main></body>');
  await page.addStyleTag({ path: path.join(media, 'editor.css') });
  await page.evaluate(() => { window.sent = []; window.acquireVsCodeApi = () => ({ postMessage: (m) => window.sent.push(m) }); });
  await page.addScriptTag({ path: path.join(media, 'asciidoc.js') });
  await page.addScriptTag({ path: path.join(media, 'editor.js') });
  const load = (t) => page.evaluate((x) => window.dispatchEvent(new MessageEvent('message', { data: { type: 'update', text: x } })), t);
  await load(text);
  return {
    page, load,
    type: (s) => page.keyboard.type(s),
    press: async (...keys) => { for (const k of keys) await page.keyboard.press(k); },
    chord: async (mod, key) => { await page.keyboard.down(mod); await page.keyboard.press(key); await page.keyboard.up(mod); },
    click: (title) => page.click(`[title^="${title}"]`),
    choose: (title, v) => page.select(`select[title^="${title}"]`, String(v)),
    boxes: () => page.$$eval('.block', (b) => b.length),
    source: async () => {
      const t = await page.evaluate(() => {
        window.dispatchEvent(new MessageEvent('message', { data: { type: 'flush', id: 'x' } }));
        return window.sent.filter((m) => m.type === 'edit').map((m) => m.text).pop();
      });
      assert.deepStrictEqual(errors, []);
      return t;
    },
  };
}

test('starts with one box; typing adds another beneath', async () => {
  const e = await editor();
  assert.strictEqual(await e.boxes(), 1);
  await e.type('H');
  assert.strictEqual(await e.boxes(), 2);
  await e.type('ello');
  assert.strictEqual(await e.boxes(), 2);
  await e.press('Enter');
  await e.type('World');
  assert.strictEqual(await e.boxes(), 3);
  assert.strictEqual(await e.source(), 'Hello\n\nWorld\n');
});

test('headings, bold, italic and size', async () => {
  const e = await editor();
  await e.type('My doc');
  await e.choose('Text style', 1);
  await e.press('Enter');
  await e.type('a ');
  await e.chord('Control', 'b');
  await e.type('bold');
  await e.chord('Control', 'b');
  await e.type(' then ');
  await e.click('Italic');
  await e.type('it');
  await e.click('Italic');
  await e.type(' big');
  await e.page.keyboard.down('Shift');
  await e.press('ArrowLeft', 'ArrowLeft', 'ArrowLeft');
  await e.page.keyboard.up('Shift');
  await e.choose('Font size', 20);
  assert.strictEqual(await e.source(), '= My doc\n\na *bold* then _it_ [.size-20]#big#\n');
  // The selection survives, so it can be toggled straight back.
  await e.choose('Font size', '');
  await e.click('Bold');
  assert.strictEqual(await e.source(), '= My doc\n\na *bold* then _it_ *big*\n');
});

test('size with nothing selected applies to the whole box', async () => {
  const e = await editor();
  await e.type('hello there');
  await e.choose('Font size', 14);
  await e.type('!');
  assert.strictEqual(await e.source(), '[.size-14]#hello there!#\n');
});

test('the size box always shows the current size', async () => {
  const e = await editor('== Head\n\nplain [.size-20]#big#\n');
  const size = () => e.page.$eval('select[title^="Font size"]', (s) => s.selectedOptions[0].textContent);
  const shows = (t) => e.page.waitForFunction((x) => document.querySelector('select[title^="Font size"]').selectedOptions[0].textContent === x, { timeout: 3000 }, t)
    .catch(async () => assert.strictEqual(await size(), t));
  await e.page.click('.block:nth-child(1) .field');
  await shows('18 pt (default)');
  await e.page.click('.block:nth-child(2) .field');
  await e.press('End');
  await shows('20 pt');
  await e.press('Home');
  await shows('11 pt (default)');
  await e.chord('Shift', 'End');
  await shows('Mixed');
  await e.choose('Font size', '');
  await shows('11 pt (default)');
  assert.strictEqual(await e.source(), '== Head\n\nplain big\n');
});

test('lists: bullets, numbers, nesting, leaving', async () => {
  const e = await editor();
  await e.click('Bulleted list');
  await e.type('one');
  await e.press('Enter', 'Tab');
  await e.type('two');
  await e.click('Numbered list');
  await e.press('Enter');
  await e.type('three');
  await e.press('Enter', 'Enter');
  await e.type('four');
  await e.press('Enter', 'Enter');
  await e.type('after');
  assert.strictEqual(await e.source(), '* one\n. two\n. three\n* four\n\nafter\n');
  const marks = await e.page.$$eval('.marker', (m) => m.map((x) => x.textContent));
  assert.deepStrictEqual(marks, ['•', '1.', '2.', '•']);
});

test('tables: insert, tab around, add and remove', async () => {
  const e = await editor();
  await e.type('Intro');
  await e.click('Insert table');
  for (const c of ['A', 'B', 'C', 'a|1', 'b']) { await e.type(c); await e.press('Tab'); }
  await e.page.evaluate(() => [...document.querySelectorAll('.tabletools button')].find((b) => b.textContent === '− Column').click());
  await e.page.evaluate(() => [...document.querySelectorAll('.tabletools button')].find((b) => b.textContent === '+ Row').click());
  await e.type('z');
  assert.strictEqual(await e.source(), 'Intro\n\n[%header,cols="1,1"]\n|===\n|A\n|B\n\n|a\\|1\n|b\n\n|\n|z\n\n|\n|\n|===\n');
  assert.strictEqual(await e.boxes(), 3);
});

test('the + between boxes adds one there, or above the first', async () => {
  const e = await editor('one\n\ntwo\n');
  const gap = async (n) => {
    const b = await (await e.page.$(`.block:nth-child(${n})`)).boundingBox();
    const plus = `.block:nth-child(${n}) > .adder`;
    await e.page.mouse.move(b.x + 300, b.y + 60);
    assert.strictEqual(await e.page.$eval(plus, (x) => getComputedStyle(x).opacity), '0');
    await e.page.mouse.move(b.x + 300, b.y - 5); // in the gap, far from the button
    assert.strictEqual(await e.page.$eval(plus, (x) => getComputedStyle(x).opacity), '1');
    await e.page.mouse.move(b.x - 16, b.y - 5, { steps: 10 }); // along the gap to the button
    const r = await (await e.page.$(plus + ' button')).boundingBox();
    assert.ok(r.x + r.width <= b.x && r.x >= 0, 'button is left of the box');
    await e.page.mouse.click(b.x - 16, b.y - 5);
  };
  await gap(2);
  await e.type('middle');
  await gap(1);
  await e.type('top');
  assert.strictEqual(await e.source(), 'top\n\none\n\nmiddle\n\ntwo\n');
});

test('alignment: paragraph, heading, list and table cell', async () => {
  const e = await editor();
  await e.type('Head');
  await e.choose('Text style', 2);
  await e.click('Align center');
  await e.press('Enter');
  await e.type('left');
  await e.press('Enter');
  await e.click('Align right');
  await e.type('r1');
  await e.press('Enter');
  await e.type('r2');
  await e.click('Align left');
  await e.press('Enter');
  await e.click('Bulleted list');
  await e.type('item');
  await e.click('Align center');
  await e.click('Insert table');
  await e.press('Tab');
  await e.click('Align right');
  await e.type('B');
  assert.strictEqual(await e.page.$eval('[title="Align right"]', (b) => b.getAttribute('aria-pressed')), 'true');
  assert.strictEqual(await e.source(), '[.text-center]\n== Head\n\nleft\n\n[.text-right]\nr1\n\nr2\n\n[.text-center]\n* item\n\n' +
    '[%header,cols="1,1,1"]\n|===\n|\n>|B\n|\n\n|\n|\n|\n\n|\n|\n|\n|===\n');
});

test('backspace joins boxes; shift+enter breaks a line', async () => {
  const e = await editor();
  await e.type('one');
  await e.press('Enter');
  await e.type('two');
  await e.press('Home', 'Backspace');
  await e.type('-');
  await e.chord('Shift', 'Enter');
  await e.type('x');
  assert.strictEqual(await e.source(), 'one- +\nxtwo\n');
});

test('outside changes (undo) reload and keep the caret', async () => {
  const e = await editor('first\n\nsecond\n');
  await e.page.click('.block:nth-child(2) .field');
  await e.press('End');
  await e.load('first\n\nsecond!\n');
  await e.press('End');
  await e.type('?');
  assert.strictEqual(await e.source(), 'first\n\nsecond!?\n');
});

test('existing markup is kept around an edit', async () => {
  const src = '= T\nAuthor <a@b.co>\n:toc:\n\nSee https://x.org[link] and `code`.\n\n[source,js]\n----\nlet a = 1;\n----\n\nimage::a.png[]\n';
  const e = await editor(src);
  await e.page.click('.block:nth-child(3) .field');
  await e.press('End');
  await e.type(' More.');
  assert.strictEqual(await e.source(), src.replace('`code`.', '`code`. More.'));
});

test('paste keeps bold and splits paragraphs, and drops everything else', async () => {
  const e = await editor();
  await e.page.evaluate(() => {
    const d = new DataTransfer();
    d.setData('text/html', '<p>a <strong>b</strong></p><p><br></p><p onclick="x()">c<img src=x onerror="window.bad=1"><script>window.bad=1</scr' + 'ipt></p>');
    d.setData('text/plain', 'a b\n\nc');
    document.activeElement.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  });
  assert.strictEqual(await e.source(), 'a *b*\n\nc\n');
  assert.strictEqual(await e.page.evaluate(() => window.bad), undefined);
});

test('PDF export', async () => {
  const pdf = await toPdf('= Title\n\n[.size-20]#Big# text\n\n|===\n|a |b\n|===\n', { baseDir: __dirname });
  assert.strictEqual(pdf.subarray(0, 5).toString(), '%PDF-');
});

if (process.env.SHOT) {
  test('screenshots', async () => {
    const e = await editor(fs.readFileSync(path.join(__dirname, '..', 'examples', 'sample.adoc'), 'utf8'));
    await e.page.addStyleTag({ content: ':root{--vscode-editor-background:#1f1f1f;--vscode-editor-foreground:#ccc;--vscode-editorWidget-background:#202020;--vscode-widget-border:#3c3c3c;--vscode-focusBorder:#0078d4;--vscode-dropdown-background:#313131;--vscode-dropdown-foreground:#ccc;--vscode-font-family:sans-serif;--vscode-editor-font-family:monospace}' });
    await e.page.click('td .field');
    const gapBox = await (await e.page.$('.block:nth-child(3)')).boundingBox();
    await e.page.mouse.move(gapBox.x + 200, gapBox.y - 5);
    await e.page.screenshot({ path: path.join(process.env.SHOT, 'editor.png') });
    fs.writeFileSync(path.join(process.env.SHOT, 'sample.pdf'), await toPdf(fs.readFileSync(path.join(__dirname, '..', 'examples', 'sample.adoc'), 'utf8'), { baseDir: __dirname }));
  });
}
