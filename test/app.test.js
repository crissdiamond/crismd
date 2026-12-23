// End-to-end tests: `npm test`. Set CRISMD_CORPUS to a folder of .md files to
// check as well that opening and saving them changes nothing (read-only).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const electron = require('electron');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
let nextPort = 9400 + Math.floor(Math.random() * 400);

class App {
  static async start(files) {
    const app = new App();
    app.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crismd-'));
    app.log = path.join(app.dir, 'log.txt');
    app.answer = path.join(app.dir, 'answer.txt');
    fs.writeFileSync(app.log, '');
    app.path = (name) => path.join(app.dir, name);
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(app.path(name), text);
    const port = nextPort++;
    const env = { ...process.env, CRISMD_TEST_LOG: app.log, CRISMD_TEST_ANSWER: app.answer };
    delete env.ELECTRON_RUN_AS_NODE;
    const target = process.env.CRISMD_EXE || electron;
    const args = process.env.CRISMD_EXE ? [] : [path.join(__dirname, 'harness.js')];
    app.process = spawn(target, [...args, `--remote-debugging-port=${port}`,
      `--user-data-dir=${path.join(app.dir, 'profile')}`, app.path(Object.keys(files)[0])], { env, stdio: 'ignore' });
    app.exited = false;
    app.process.on('exit', () => { app.exited = true; });
    let page;
    for (let i = 0; i < 100 && !page; i++) {
      await sleep(100);
      try {
        page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(t => t.type === 'page');
      } catch { /* not listening yet */ }
    }
    assert.ok(page, 'the app opened a window');
    app.socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise(r => { app.socket.onopen = r; });
    app.id = 0;
    app.waiting = new Map();
    app.dialogs = [];
    app.accept = true;
    app.socket.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (app.waiting.has(message.id)) app.waiting.get(message.id)(message);
      if (message.method === 'Page.javascriptDialogOpening') {
        app.dialogs.push(message.params.message);
        app.send('Page.handleJavaScriptDialog', { accept: app.accept });
      }
    };
    await app.send('Page.enable');
    await app.until('typeof tabs !== "undefined" && tabs.length === 1');
    return app;
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async run(expression) {
    const { result } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }

  async until(expression) {
    for (let i = 0; i < 60; i++) {
      if (await this.run(expression)) return;
      await sleep(50);
    }
    assert.fail(`never true: ${expression}`);
  }

  async key(key, modifiers = 0) {
    const codes = { Tab: 9, Enter: 13, Backspace: 8, z: 90, s: 83 };
    const event = { key, code: key.length === 1 ? 'Key' + key.toUpperCase() : key, windowsVirtualKeyCode: codes[key], modifiers };
    const text = key === 'Enter' ? '\r' : undefined;
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', text, ...event });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  }

  type(text) { return this.send('Input.insertText', { text }); }
  press(name) { return this.run(`document.querySelector('[data-table="${name}"]').dispatchEvent(new MouseEvent('mousedown', {bubbles: true, cancelable: true}))`); }

  // Puts the caret at the end of the first element that matches
  caret(selector) {
    return this.run(`(() => { const el = markdownBody.querySelector(${JSON.stringify(selector)}); markdownBody.focus();
      const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`);
  }

  async edit(name, text) {
    fs.writeFileSync(this.path(name), text);
    await this.open(name);
    await this.run('enterEditMode()');
    assert.equal(await this.run('isEditing'), true);
  }

  open(name) {
    return this.run(`electronAPI.readFile(${JSON.stringify(this.path(name))}).then(r => openFileContent(r.name, r.path, r.content))`);
  }

  async save() {
    assert.equal(await this.run('saveEdit()'), true);
  }

  read(name) { return fs.readFileSync(this.path(name), 'utf8'); }
  logged() { return fs.readFileSync(this.log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }

  async stop() {
    if (!this.exited) this.process.kill();
    for (let i = 0; i < 50 && !this.exited; i++) await sleep(50);
    this.socket.close();
    fs.rmSync(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const EVERYTHING = `---
title: Test
status: draft
---

# Head
Text straight after a heading,
wrapped by hand
at a width.

<!-- keep me -->

* star item
* another
    1. nested

| A | B |
|:--|--:|
| a \\| b | 2 |

Footnote.[^1] And my_file_name.

[^1]: The note.

[ref]: https://example.com "Title"

A [ref] link.

<div align="center">
raw <b>html</b>
</div>

- [ ] open
- [x] done

\`\`\`python
print("hi")
\`\`\`

***

Last line`;

let app;
before(async () => { app = await App.start({ 'main.md': '# Main\n\n[web](https://example.com/page) [mail](mailto:a@example.com) [file](other.md)\n' }); });
after(() => app.stop());

test('a web link opens in the browser and the app stays put', async () => {
  const at = await app.run('location.href');
  await app.run(`markdownBody.querySelectorAll('a').forEach(a => a.click())`);
  await app.run(`window.open('https://example.com/popup')`);
  await sleep(500);
  assert.equal(await app.run('location.href'), at);
  assert.deepEqual(app.logged().map(e => e.browser), ['https://example.com/page', 'mailto:a@example.com', 'https://example.com/popup']);
});

test('another page in the window gets no file access', async () => {
  const other = await App.start({ 'a.md': '# A\n', 'secret.txt': 'SECRET' });
  const server = http.createServer((q, r) => r.end('<h1>remote</h1>')).listen(0);
  try {
    await other.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` });
    await sleep(700);
    const answer = await other.run(`typeof electronAPI === 'undefined' ? 'no bridge'
      : electronAPI.readFile(${JSON.stringify(other.path('secret.txt'))}).then(r => r.content, e => 'refused')`);
    assert.match(answer, /^(refused|no bridge)$/);
  } finally {
    server.close();
    await other.stop();
  }
});

test('scripts inside a document do not run', async () => {
  fs.writeFileSync(app.path('evil.md'), '<img src=x onerror="window.hit=1"><script>window.hit=1</script>\n\n<a href="javascript:window.hit=1">x</a>\n');
  await app.open('evil.md');
  await app.run(`markdownBody.querySelectorAll('a').forEach(a => a.click())`);
  await sleep(200);
  assert.equal(await app.run('window.hit'), undefined);
});

test('saving without changes leaves the file untouched', async () => {
  for (const [name, text] of [['lf.md', EVERYTHING], ['crlf.md', '\uFEFF' + EVERYTHING.replace(/\n/g, '\r\n') + '\r\n']]) {
    await app.edit(name, text);
    const { mtimeMs } = fs.statSync(app.path(name));
    await app.save();
    assert.equal(app.read(name), text);
    assert.equal(fs.statSync(app.path(name)).mtimeMs, mtimeMs);
  }
});

test('an edit changes only its own paragraph', async () => {
  const text = EVERYTHING.replace(/\n/g, '\r\n');
  await app.edit('one.md', text);
  await app.run(`[...markdownBody.children].find(e => e.textContent.startsWith('Footnote')).id = 'here'`);
  await app.run(`(() => { const e = document.getElementById('here'); e.removeAttribute('id'); e.classList.add('t'); })()`);
  await app.caret('.t');
  await app.type(' Added.');
  await app.save();
  assert.equal(app.read('one.md'), text.replace('And my_file_name.', 'And my_file_name. Added.'));
});

test('hand-wrapped lines keep their line breaks when edited', async () => {
  await app.edit('wrap.md', '# T\n\none\ntwo  \nthree\n\nend\n');
  await app.caret('p');
  await app.type('!');
  await app.save();
  assert.equal(app.read('wrap.md'), '# T\n\none\ntwo  \nthree!\n\nend\n');
});

test('placeholders and inline HTML survive an edit', async () => {
  await app.edit('angle.md', '# Task: <title>\n\nH<sub>2</sub>O in <slug>\n\nNote <!-- hidden --> here\n');
  assert.match(await app.run('markdownBody.innerText'), /Task: <title>[^]*in <slug>/);
  await app.caret('h1');
  await app.type('!');
  await app.caret('p');
  await app.type('!');
  await app.save();
  assert.equal(app.read('angle.md'), '# Task: <title>!\n\nH<sub>2</sub>O in <slug>!\n\nNote <!-- hidden --> here\n');
});

test('typing new paragraphs with Enter', async () => {
  await app.edit('enter.md', '# T\n\none\n\nlast\n');
  await app.caret('p');
  await app.key('Enter');
  await app.type('two');
  await app.save();
  assert.equal(app.read('enter.md'), '# T\n\none\n\ntwo\n\nlast\n');
});

test('editing a list keeps its marker, nesting and boxes', async () => {
  await app.edit('list.md', '* one\n* two\n  * deep\n* three\n\ntext\n\n- [ ] open\n- [x] done\n');
  await app.caret(':scope > ul > li:last-child');
  await app.type(' more');
  await app.run(`markdownBody.querySelector('input').click()`);
  await app.save();
  assert.equal(app.read('list.md'), '* one\n* two\n  * deep\n* three more\n\ntext\n\n- [x] open\n- [x] done\n');
});

test('insert a table, fill it with Tab, grow it, save it', async () => {
  await app.edit('table.md', '# T\n\nBefore\n\nAfter\n');
  await app.caret('p');
  await app.press('insert-table');
  for (const text of ['Name', 'a | b', 'Note', '1', '', '3']) {
    await app.type(text);
    await app.key('Tab');
  }
  await app.type('4');
  await app.key('Tab');
  await app.key('Tab');
  await app.key('Tab'); // past the last cell: a new row
  await app.type('new row');
  await app.save();
  assert.equal(app.read('table.md'), [
    '# T', '', 'Before', '',
    '| Name | a \\| b | Note |', '| --- | --- | --- |', '| 1 |  | 3 |', '| 4 |  |  |', '| new row |  |  |',
    '', 'After', ''].join('\n'));
  assert.equal(await app.run(`markdownBody.querySelectorAll('table tr').length + ':' + markdownBody.querySelector('tr:last-child').cells.length`), '4:3');
});

test('rows and columns: add, delete, undo, alignment kept', async () => {
  const text = '| A | B |\n| :--- | ---: |\n| 1 | 2 |\n| 3 | 4 |\n';
  await app.edit('grid.md', text);
  await app.caret('td');
  await app.press('add-row');
  await app.type('x');
  await app.press('add-column');
  await app.type('y');
  await app.caret('tbody tr:last-child td');
  await app.press('delete-row');
  await app.key('z', 2);
  assert.equal(await app.run(`markdownBody.querySelectorAll('tr').length`), 4);
  await app.caret('tbody tr:last-child td');
  await app.press('delete-row');
  await app.caret('th');
  await app.press('delete-row'); // the header stays
  await app.save();
  assert.equal(app.read('grid.md'), '| A |  | B |\n| :--- | --- | ---: |\n| 1 |  | 2 |\n| x | y |  |\n');
});

test('delete a column, then the table', async () => {
  await app.edit('del.md', '| A | B |\n|---|---|\n| 1 | 2 |\n\nend\n');
  await app.caret('td');
  await app.press('delete-column');
  assert.equal(await app.run(`markdownBody.querySelector('table').innerText.replace(/\\s+/g, ' ').trim()`), 'B 2');
  await app.caret('td');
  await app.press('delete-table');
  await app.save();
  assert.equal(app.read('del.md'), 'end\n');
});

test('Enter in a cell stays in the cell', async () => {
  await app.edit('cell.md', '| A | B |\n|---|---|\n| 1 | 2 |\n');
  await app.caret('td');
  await app.key('Enter');
  await app.type('b');
  await app.save();
  assert.equal(app.read('cell.md'), '| A | B |\n| --- | --- |\n| 1<br>b | 2 |\n');
});

const paste = (html, plain) => `(() => { const d = new DataTransfer(); d.setData('text/html', ${JSON.stringify(html)}); d.setData('text/plain', ${JSON.stringify(plain)});
  document.activeElement.dispatchEvent(new ClipboardEvent('paste', {clipboardData: d, bubbles: true, cancelable: true})); })()`;

test('paste a table from Excel, and cells into a cell', async () => {
  await app.edit('excel.md', 'Before\n');
  await app.caret('p');
  await app.run(paste('<html><head><style>td{color:red}</style></head><body><table border=0><colgroup><col width=64></colgroup><tr><td class=x style="width:48pt">Item</td><td align=right>Cost</td></tr><tr><td>Pen</td><td align=right>1.5</td></tr></table></body></html>', 'Item\tCost\nPen\t1.5'));
  await app.caret('tbody tr:last-child td');
  await app.run(paste('<table><tr><td>a</td><td>b</td></tr></table>', 'a\tb'));
  await app.save();
  assert.equal(app.read('excel.md'), 'Before\n\n| Item | Cost |\n| --- | ---: |\n| Pena b | 1.5 |\n');
});

test('a file changed elsewhere is never overwritten silently', async () => {
  await app.edit('shared.md', 'mine\n');
  await app.caret('p');
  await app.type(' edited');
  fs.writeFileSync(app.path('shared.md'), 'theirs\n');
  app.accept = false;
  app.dialogs = [];
  assert.equal(await app.run('saveEdit()'), false);
  assert.match(app.dialogs[0], /changed by another program/);
  assert.equal(app.read('shared.md'), 'theirs\n');
  assert.equal(await app.run('isEditing'), true);
  app.accept = true;
  await app.save();
  assert.equal(app.read('shared.md'), 'mine edited\n');
});

test('an open file shows changes made elsewhere', async () => {
  fs.writeFileSync(app.path('fresh.md'), 'old\n');
  await app.open('fresh.md');
  fs.writeFileSync(app.path('fresh.md'), 'new\n');
  await app.run(`window.dispatchEvent(new Event('focus'))`);
  await app.until(`markdownBody.innerText.trim() === 'new'`);
  fs.writeFileSync(app.path('fresh.md'), 'newer\n');
  await app.open('fresh.md');
  assert.equal(await app.run('markdownBody.innerText.trim()'), 'newer');
});

for (const [answer, name, closes, text] of [[2, 'Cancel', false, 'text\n'], [1, 'Don\'t save', true, 'text\n'], [0, 'Save', true, 'text more\n']]) {
  test(`closing with unsaved edits asks first: ${name}`, async () => {
    const other = await App.start({ 'c.md': 'text\n' });
    try {
      fs.writeFileSync(other.answer, String(answer));
      await other.run('enterEditMode()');
      await other.caret('p');
      await other.type(' more');
      await sleep(100);
      other.run(`document.getElementById('close-btn').click()`).catch(() => {});
      if (closes) for (let i = 0; i < 100 && !other.exited; i++) await sleep(50);
      else await sleep(1000);
      assert.equal(other.logged().length, 1);
      assert.equal(other.exited, closes);
      assert.equal(other.read('c.md'), text);
    } finally {
      await other.stop();
    }
  });
}

test('closing without edits does not ask', async () => {
  const other = await App.start({ 'c.md': 'text\n' });
  await other.run('enterEditMode()');
  other.run(`document.getElementById('close-btn').click()`).catch(() => {});
  for (let i = 0; i < 40 && !other.exited; i++) await sleep(50);
  assert.equal(other.exited, true);
  assert.equal(other.logged().length, 0);
  await other.stop();
});

test('corpus: opening and saving changes nothing', { skip: !process.env.CRISMD_CORPUS }, async (t) => {
  const files = fs.readdirSync(process.env.CRISMD_CORPUS, { recursive: true })
    .filter(f => /\.md$/i.test(f) && !/node_modules/.test(f)).map(f => path.join(process.env.CRISMD_CORPUS, f));
  let blocks = 0;
  const reworded = [];
  const failed = [];
  for (const file of files) {
    let content;
    try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
    if (content.length > 400000) continue;
    const r = await app.run(`(() => {
      const text = MarkdownBlocks.readFormat(${JSON.stringify(content)}).text;
      const doc = MarkdownBlocks.split(text);
      if (!doc) return { split: false };
      const box = document.createElement('div');
      MarkdownBlocks.renderForEditing(box, doc);
      const same = MarkdownBlocks.serialize(box, doc) === text;
      // Now pretend every block was edited, and compare what a reader would see
      const seen = (md) => { const d = document.createElement('div'); d.innerHTML = MarkdownBlocks.sanitize(marked.parse(md)); return d.textContent.replace(/\\s+/g, ''); };
      const lost = [];
      doc.blocks.forEach((b, i) => {
        const el = box.children[i];
        if (el.classList.contains('source-box')) return;
        const one = document.createElement('div'); const c = el.cloneNode(true); c.classList.add('x'); one.appendChild(c);
        const out = MarkdownBlocks.serialize(one, doc);
        const d = document.createElement('div'); d.innerHTML = b.html;
        if (seen(out) !== d.textContent.replace(/\\s+/g, '')) { const x = seen(out), y = d.textContent.replace(/\\s+/g, ''); let k = 0; while (x[k] === y[k]) k++; lost.push([b.token.type, y.slice(Math.max(0, k - 30), k + 40), x.slice(Math.max(0, k - 30), k + 40)]); }
      });
      return { split: true, same, blocks: doc.blocks.length, lost };
    })()`);
    if (!r.split) { // the app declines to edit these, so they are safe
      t.diagnostic(`not editable: ${path.basename(file)}`);
      continue;
    }
    if (!r.same) failed.push(path.basename(file));
    blocks += r.blocks;
    reworded.push(...r.lost);
  }
  t.diagnostic(`${files.length} files, ${blocks} blocks; ${reworded.length} would read differently after an edit`);
  reworded.slice(0, 12).forEach(x => t.diagnostic(JSON.stringify(x)));
  assert.deepEqual(failed, []);
});
