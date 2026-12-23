// Table editing inside the formatted editor.

const TableTools = (() => {
  let root = null;
  let onChange = () => {};
  let undoStack = [];

  function caretElement() {
    const selection = window.getSelection();
    if (!selection.rangeCount) return null;
    const node = selection.anchorNode;
    const el = node.nodeType === 1 ? node : node.parentElement;
    return el && root.contains(el) ? el : null;
  }

  function currentCell() {
    const el = caretElement();
    const cell = el && el.closest('td, th');
    return cell && root.contains(cell) ? cell : null;
  }

  function currentBlock() {
    let el = caretElement();
    if (!el || el === root) return null;
    while (el.parentElement !== root) el = el.parentElement;
    return el;
  }

  function placeCaret(el) {
    root.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    el.scrollIntoView({ block: 'nearest' });
  }

  // The browser's own undo doesn't know about changes made to the table
  // structure, so those keep a copy of the document before and after.
  function change(action) {
    const before = root.innerHTML;
    action();
    if (root.innerHTML === before) return;
    undoStack.push({ before, after: root.innerHTML });
    if (undoStack.length > 50) undoStack.shift();
    onChange();
  }

  function undo() {
    const last = undoStack[undoStack.length - 1];
    if (!last || root.innerHTML !== last.after) return false;
    undoStack.pop();
    root.innerHTML = last.before;
    onChange();
    return true;
  }

  function newCell(tag, like) {
    const cell = document.createElement(tag);
    const align = like && like.getAttribute('align');
    if (align) cell.setAttribute('align', align);
    cell.appendChild(document.createElement('br'));
    return cell;
  }

  function buildTable(columns, rows) {
    const table = document.createElement('table');
    const head = table.createTHead().insertRow();
    for (let c = 0; c < columns; c++) head.appendChild(newCell('th'));
    const body = table.createTBody();
    for (let r = 0; r < rows; r++) {
      const row = body.insertRow();
      for (let c = 0; c < columns; c++) row.appendChild(newCell('td'));
    }
    return table;
  }

  function insertBlock(el) {
    const block = currentBlock();
    if (block && block.tagName === 'P' && !block.textContent.trim() && !block.querySelector('img')) {
      block.replaceWith(el);
    } else if (block) {
      block.after(el);
    } else {
      root.appendChild(el);
    }
    if (!el.nextElementSibling) el.after(MarkdownBlocks.emptyParagraph());
  }

  function insertTable() {
    const table = buildTable(3, 2);
    change(() => insertBlock(table));
    placeCaret(table.rows[0].cells[0]);
  }

  function addRow() {
    const cell = currentCell();
    if (!cell) return;
    const row = cell.parentElement;
    const table = cell.closest('table');
    const fresh = document.createElement('tr');
    for (const c of row.cells) fresh.appendChild(newCell('td', c));
    change(() => {
      if (row === table.rows[0]) {
        const body = table.tBodies[0] && !table.tBodies[0].contains(row) ? table.tBodies[0] : null;
        if (body) body.prepend(fresh);
        else if (row.closest('thead')) table.createTBody().appendChild(fresh);
        else row.after(fresh);
      } else {
        row.after(fresh);
      }
    });
    placeCaret(fresh.cells[cell.cellIndex]);
  }

  function addColumn() {
    const cell = currentCell();
    if (!cell) return;
    const table = cell.closest('table');
    const at = cell.cellIndex;
    change(() => {
      for (const row of table.rows) {
        const beside = row.cells[Math.min(at, row.cells.length - 1)];
        beside.after(newCell(beside.tagName));
      }
    });
    placeCaret(cell.parentElement.cells[at + 1]);
  }

  function deleteRow() {
    const cell = currentCell();
    if (!cell) return;
    const table = cell.closest('table');
    const row = cell.parentElement;
    if (row === table.rows[0]) return; // a Markdown table needs its header
    const next = table.rows[row.rowIndex + 1] || table.rows[row.rowIndex - 1];
    const at = cell.cellIndex;
    change(() => row.remove());
    placeCaret(next.cells[Math.min(at, next.cells.length - 1)]);
  }

  function deleteColumn() {
    const cell = currentCell();
    if (!cell) return;
    const table = cell.closest('table');
    const row = cell.parentElement;
    const at = cell.cellIndex;
    if (row.cells.length === 1) return deleteTable();
    change(() => {
      for (const r of table.rows) if (r.cells[at]) r.deleteCell(at);
    });
    placeCaret(row.cells[Math.min(at, row.cells.length - 1)]);
  }

  function deleteTable() {
    const cell = currentCell();
    if (!cell) return;
    const gap = MarkdownBlocks.emptyParagraph();
    change(() => cell.closest('table').replaceWith(gap));
    placeCaret(gap);
  }

  function moveCell(step) {
    const cell = currentCell();
    const cells = [...cell.closest('table').querySelectorAll('th, td')];
    const next = cells[cells.indexOf(cell) + step];
    if (next) placeCaret(next);
    else if (step > 0) {
      addRow();
      placeCaret(currentCell().parentElement.cells[0]);
    }
  }

  function handleKey(e) {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z') {
      if (undo()) e.preventDefault();
      return;
    }
    if (!currentCell()) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      moveCell(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      document.execCommand('insertLineBreak');
    }
  }

  const PASTE = {
    ALLOWED_TAGS: ['p', 'br', 'div', 'span', 'b', 'strong', 'i', 'em', 's', 'del', 'strike', 'a', 'code', 'pre',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'blockquote', 'hr', 'img',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'align', 'start'],
    ALLOW_DATA_ATTR: false
  };

  // Tables copied from Excel or Word come without header cells
  function promoteHeader(table) {
    for (const cell of [...table.rows[0].cells]) {
      if (cell.tagName === 'TH') continue;
      const th = document.createElement('th');
      th.innerHTML = cell.innerHTML;
      const align = cell.getAttribute('align');
      if (align) th.setAttribute('align', align);
      cell.replaceWith(th);
    }
  }

  function handlePaste(e) {
    const html = e.clipboardData.getData('text/html');
    if (currentCell()) {
      e.preventDefault();
      const text = e.clipboardData.getData('text/plain').replace(/\s*[\r\n\t]+\s*/g, ' ').trim();
      document.execCommand('insertText', false, text);
      return;
    }
    if (!html) return;
    e.preventDefault();
    const template = document.createElement('template');
    template.innerHTML = DOMPurify.sanitize(html, PASTE);
    const tables = [...template.content.querySelectorAll('table')].filter(t => t.rows.length);
    tables.forEach(promoteHeader);
    if (tables.length === 1 && template.content.textContent.trim() === tables[0].textContent.trim()) {
      change(() => insertBlock(tables[0]));
      placeCaret(tables[0].rows[0].cells[0]);
      return;
    }
    document.execCommand('insertHTML', false, template.innerHTML);
  }

  const commands = {
    'insert-table': insertTable,
    'add-row': addRow,
    'add-column': addColumn,
    'delete-row': deleteRow,
    'delete-column': deleteColumn,
    'delete-table': deleteTable
  };

  function setup(element, changed) {
    root = element;
    onChange = changed;
    root.addEventListener('keydown', (e) => { if (root.isContentEditable) handleKey(e); });
    root.addEventListener('paste', (e) => { if (root.isContentEditable) handlePaste(e); });
    document.addEventListener('selectionchange', () => {
      document.body.classList.toggle('in-table', root.isContentEditable && Boolean(currentCell()));
    });
  }

  return { setup, run: (name) => commands[name](), reset: () => { undoStack = []; } };
})();
