'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const puppeteer = require('puppeteer-core');

const work = process.env.TEST_WORK;
const lines = [];
const say = (s) => { lines.push(s); fs.writeFileSync(path.join(work, 'result.txt'), lines.join('\n')); };

async function until(what, fn) {
  const end = Date.now() + 15000;
  let last;
  while (Date.now() < end) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out: ${what} (last: ${last})`);
}

exports.run = async () => {
  let browser;
  let page;
  try {
    const file = path.join(work, 'doc.adoc');
    fs.writeFileSync(file, 'Hi\r\n\r\nkeep `me`\r\n');
    const uri = vscode.Uri.file(file);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.commands.executeCommand('vscode.open', uri);
    await until('visual editor is the default', () => {
      const t = vscode.window.tabGroups.activeTabGroup.activeTab;
      return t && t.input.viewType === 'asciidocVisual.editor';
    });
    say('ok - .adoc files open in the visual editor');

    browser = await puppeteer.connect({ browserURL: `http://127.0.0.1:${process.env.TEST_PORT}`, defaultViewport: null });
    page = await until('workbench page', async () => (await browser.pages()).find((p) => p.url().includes('workbench')));
    await page.setViewport({ width: 1280, height: 860 }); // the windowless default is tiny
    const frame = await until('editor frame', async () => {
      for (const f of page.frames()) if (await f.$('.field').catch(() => null)) return f;
      return null;
    });
    const texts = () => frame.$$eval('.field', (f) => f.map((x) => x.textContent));
    await until('editor takes focus', async () => {
      await (await frame.$('.field')).click();
      return frame.evaluate(() => document.hasFocus() && !!document.activeElement.field);
    });
    await page.keyboard.press('End');
    await page.keyboard.type(' there');
    await page.keyboard.down('Control');
    await page.keyboard.press('s'); // straight away, before the typing delay has passed
    await page.keyboard.up('Control');
    await until('saved to disk', () => fs.readFileSync(file, 'utf8') === 'Hi there\r\n\r\nkeep `me`\r\n');
    say('ok - Ctrl+S saves the latest typing, CRLF kept');

    await page.keyboard.down('Control');
    await page.keyboard.press('z');
    await page.keyboard.up('Control');
    await until('undo reaches the editor', async () => doc.getText().startsWith('Hi\r\n') && (await texts())[0] === 'Hi');
    say('ok - Ctrl+Z undoes');

    const edit = new vscode.WorkspaceEdit();
    edit.insert(uri, new vscode.Position(0, 0), '= ');
    await vscode.workspace.applyEdit(edit);
    await until('source edit shows up', () => frame.$('.l1'));
    say('ok - edits to the source show up in the visual editor');

    await frame.click('[title^="Preview"]');
    const pdfFrame = await until('preview shows a page', async () => {
      for (const f of page.frames()) if (await f.$('.page canvas').catch(() => null)) return f;
      return null;
    });
    const ink = () => pdfFrame.$eval('.page canvas', (c) => {
      const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 128) n++;
      return n;
    });
    const before = await until('preview has text', ink);
    say('ok - Preview button shows the PDF');
    await frame.click('.block:nth-child(2) .field');
    await page.keyboard.press('End');
    await page.keyboard.type(' and quite a lot more text');
    await until('preview follows typing', async () => (await ink()) > before * 1.3);
    assert.ok(await frame.evaluate(() => document.hasFocus() && !!document.activeElement.field), 'typing keeps focus');
    say('ok - preview updates while typing, without taking focus');
    if (process.env.SHOT) await page.screenshot({ path: path.join(process.env.SHOT, 'preview.png') });

    const out = vscode.Uri.file(path.join(work, 'doc.pdf'));
    await vscode.commands.executeCommand('asciidocVisual.pdf', uri, out);
    assert.strictEqual(fs.readFileSync(out.fsPath).subarray(0, 5).toString(), '%PDF-');
    say('ok - PDF export');

    await vscode.commands.executeCommand('asciidocVisual.source');
    await until('source beside', () => vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri.fsPath === file);
    say('ok - source opens beside');
    if (process.env.SHOT) await page.screenshot({ path: path.join(process.env.SHOT, 'vscode.png') });
  } catch (e) {
    say(`not ok - ${e.stack}`);
    if (page && process.env.SHOT) {
      for (const f of page.frames()) {
        say(`frame ${f.url().slice(0, 90)} ${await f.evaluate(() => JSON.stringify([innerWidth, innerHeight, document.visibilityState, document.hasFocus(), document.querySelectorAll('.field').length])).catch(String)}`);
      }
      await Promise.race([page.screenshot({ path: path.join(process.env.SHOT, 'vscode-fail.png') }).catch((x) => say(String(x))), new Promise((r) => setTimeout(r, 5000))]);
    }
    throw e;
  } finally {
    if (browser) browser.disconnect();
  }
};
