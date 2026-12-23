// Block-preserving Markdown editing.
//
// The source is split into top-level blocks. Each block keeps its exact source
// text, and saving converts only the blocks whose HTML changed. Everything else
// goes back to the file character for character.

const MarkdownBlocks = (() => {
  const FRONT_MATTER = /^---[ \t]*\n(?=[\w"'-]+[ \t]*:)[\s\S]*?\n---[ \t]*(?=\n|$)/;
  const HARD_BREAK = /( {2,}|\\)\n/;

  // Raw HTML tags with a meaning in a document. Anything else in angle
  // brackets, such as <slug>, is a placeholder and is shown as text.
  const HTML_TAGS = new Set(('a abbr b bdi bdo blockquote br caption center cite code col colgroup dd del details dfn div dl dt ' +
    'em figcaption figure font h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p picture pre q s samp section small source span ' +
    'strike strong style sub summary sup table tbody td tfoot th thead tr u ul var video wbr script iframe input button form').split(' '));
  // Inline tags that survive an edit when they have no attributes
  const EDITABLE_TAGS = new Set('b strong i em s del strike code br sub sup u ins kbd mark'.split(' '));

  const tagName = (html) => ((html.match(/^\s*<\/?([a-z][\w:-]*)/i) || [])[1] || '').toLowerCase();
  const isPlaceholder = (html) => Boolean(tagName(html)) && !HTML_TAGS.has(tagName(html));
  const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  // The app shows single newlines as line breaks. Mark them, so an edited
  // paragraph gets them back as plain newlines and not as hard breaks.
  function configure(marked) {
    marked.use({
      gfm: true,
      breaks: true,
      pedantic: false,
      renderer: {
        br(token) {
          return HARD_BREAK.test(token.raw) ? '<br>' : '<br data-soft="1">';
        },
        html(token) {
          if (!isPlaceholder(token.text)) return token.text;
          return token.block ? `<p>${escapeHtml(token.text.trim())}</p>\n` : escapeHtml(token.text);
        }
      }
    });
  }

  function sanitize(html) {
    return DOMPurify.sanitize(html, { FORBID_TAGS: ['style', 'form'] });
  }

  // Line endings and the byte order mark are put back on save
  function readFormat(content) {
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
    const crlf = (content.match(/\r\n/g) || []).length;
    const lf = (content.match(/(^|[^\r])\n/g) || []).length;
    return { bom, eol: crlf > lf ? '\r\n' : '\n', text: content.slice(bom.length).replace(/\r\n?/g, '\n') };
  }

  function writeFormat(text, format) {
    return format.bom + (format.eol === '\n' ? text : text.replace(/\n/g, format.eol));
  }

  function splitFrontMatter(text) {
    const match = text.match(FRONT_MATTER);
    return match ? { front: match[0], body: text.slice(match[0].length) } : { front: '', body: text };
  }

  function split(text) {
    const { front, body } = splitFrontMatter(text);
    const tokens = marked.lexer(body);
    if (tokens.map(t => t.raw).join('') !== body) return null;

    let prefix = '';
    const blocks = [];
    const addGap = (gap) => {
      if (blocks.length) blocks[blocks.length - 1].gap += gap;
      else prefix += gap;
    };
    if (front) blocks.push({ raw: front, gap: '', token: null });
    for (const token of tokens) {
      if (token.type === 'space') {
        addGap(token.raw);
        continue;
      }
      const raw = token.raw.replace(/\n+$/, '');
      blocks.push({ raw, gap: token.raw.slice(raw.length), token });
    }
    return { prefix, blocks };
  }

  // Shows source that has no editable form (front matter, comments, raw HTML)
  function sourceBox(raw) {
    const el = document.createElement('div');
    el.className = 'source-box';
    el.contentEditable = 'false';
    el.title = 'Kept exactly as written in the file';
    el.textContent = raw;
    return el;
  }

  // Comments and tags with attributes would not survive the formatted editor
  function hasFragileHtml(token) {
    let fragile = false;
    marked.walkTokens([token], (t) => {
      if (t.type !== 'html' || isPlaceholder(t.text)) return;
      const plain = /^<\/?[a-z][\w:-]*\s*\/?>$/i.test(t.text.trim());
      if (!plain || !EDITABLE_TAGS.has(tagName(t.text))) fragile = true;
    });
    return fragile;
  }

  function renderBlock(block) {
    if (block.token && block.token.type !== 'def' && !hasFragileHtml(block.token)) {
      const template = document.createElement('template');
      template.innerHTML = sanitize(marked.parser([block.token]));
      const nodes = [...template.content.childNodes].filter(n => n.nodeType !== 3 || n.textContent.trim());
      if (nodes.length === 1 && nodes[0].nodeType === 1) return nodes[0];
    }
    return sourceBox(block.raw);
  }

  function renderForEditing(container, doc) {
    container.innerHTML = '';
    doc.blocks.forEach((block, i) => {
      const el = renderBlock(block);
      el.dataset.b = i;
      el.querySelectorAll('input[type="checkbox"]').forEach(cb => { cb.disabled = false; });
      container.appendChild(el);
      block.html = el.outerHTML;
      block.tag = el.tagName;
    });
    // Leave somewhere to type after a last block that can't hold the caret
    const last = container.lastElementChild;
    if (!last || last.tagName === 'TABLE' || last.classList.contains('source-box')) {
      container.appendChild(emptyParagraph());
    }
  }

  function emptyParagraph() {
    const p = document.createElement('p');
    p.appendChild(document.createElement('br'));
    return p;
  }

  let service = null;

  function turndown() {
    if (service) return service;
    service = new TurndownService({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
      emDelimiter: '*',
      hr: '---'
    });
    service.use(turndownPluginGfm.highlightedCodeBlock);
    service.keep(['sub', 'sup', 'u', 'ins', 'kbd', 'mark']);

    const escape = service.escape.bind(service);
    service.escape = (s) => escape(s)
      .replace(/(\w)\\_(?=\w)/g, '$1_')                     // my_file_name
      .replace(/\\\[(\^[^\]\\\s]+)\\\]/g, '[$1]');          // [^1]

    service.addRule('lineBreak', {
      filter: 'br',
      replacement: (content, node) => (node.hasAttribute('data-soft') ? '\n' : '  \n')
    });
    service.addRule('strikethrough', {
      filter: ['del', 's', 'strike'],
      replacement: (content) => (content.trim() ? `~~${content}~~` : content)
    });
    service.addRule('checkbox', {
      filter: (node) => node.nodeName === 'INPUT' && node.getAttribute('type') === 'checkbox',
      replacement: (content, node) => {
        const next = node.nextSibling;
        const spaced = next && /^\s/.test(next.textContent);
        return (node.hasAttribute('checked') ? '[x]' : '[ ]') + (spaced ? '' : ' ');
      }
    });
    service.addRule('listItem', {
      filter: 'li',
      replacement: (content, node, options) => {
        const parent = node.parentNode;
        let prefix = options.bulletListMarker + ' ';
        if (parent.nodeName === 'OL') {
          const start = Number(parent.getAttribute('start') || 1);
          prefix = (start + [...parent.children].indexOf(node)) + '. ';
        }
        const loose = /\n$/.test(content);
        const text = content.replace(/^\n+|\n+$/g, '') + (loose ? '\n' : '');
        const indented = text.replace(/\n(?=[^\n])/g, '\n' + ' '.repeat(prefix.length));
        return prefix + indented + (node.nextSibling ? '\n' : '');
      }
    });
    service.addRule('table', {
      filter: 'table',
      replacement: (content, node) => '\n\n' + tableToMarkdown(node) + '\n\n'
    });
    return service;
  }

  function cellToMarkdown(cell) {
    return turndown().turndown(cell.innerHTML || ' ')
      .replace(/\|/g, '\\|')
      .replace(/ *\n+ */g, '<br>')
      .trim();
  }

  // The first row is always the header: Markdown tables can't do without one
  function tableToMarkdown(table) {
    const rows = [...table.rows].filter(r => r.cells.length);
    if (!rows.length) return '';
    const width = Math.max(...rows.map(r => r.cells.length));
    const line = (cells) => '| ' + cells.join(' | ') + ' |';
    const rule = Array.from({ length: width }, (_, i) => {
      const cell = rows[0].cells[i];
      return { left: ':---', right: '---:', center: ':---:' }[cell && cell.getAttribute('align')] || '---';
    });
    const body = rows.map(r => line(Array.from({ length: width }, (_, i) => (r.cells[i] ? cellToMarkdown(r.cells[i]) : ''))));
    return [body[0], line(rule), ...body.slice(1)].join('\n');
  }

  function elementToMarkdown(el, block) {
    const marker = block && block.raw.match(/^\s*([-*+])\s/);
    turndown().options.bulletListMarker = marker ? marker[1] : '-';
    let markdown = turndown().turndown(el.outerHTML);
    // The editor puts non-breaking spaces where the author typed plain ones
    if (!block || !block.raw.includes('\u00A0')) markdown = markdown.replace(/\u00A0/g, ' ');
    return markdown;
  }

  function serialize(container, doc) {
    let out = doc.prefix;
    let prev = null;
    for (const node of container.childNodes) {
      if (node.nodeType !== 1 && node.nodeType !== 3) continue;
      let el = node;
      if (node.nodeType === 3) {
        if (!node.textContent.trim()) continue;
        el = document.createElement('p');
        el.textContent = node.textContent;
      }
      const index = el.dataset.b === undefined ? null : Number(el.dataset.b);
      const block = index === null ? null : doc.blocks[index];
      const intact = Boolean(block) && el.outerHTML === block.html;
      const markdown = intact ? block.raw : elementToMarkdown(el, block);
      if (!markdown.trim()) continue;

      const sameKind = Boolean(block) && el.tagName === block.tag;
      if (prev) {
        const neighbours = prev.sameKind && sameKind && index === prev.index + 1;
        const gap = neighbours ? doc.blocks[prev.index].gap : '';
        out += gap || (neighbours && intact && prev.intact ? '' : '\n\n');
      }
      out += markdown;
      prev = { index, sameKind, intact };
    }
    if (!prev) return out;
    return out + (prev.index === doc.blocks.length - 1 ? doc.blocks[prev.index].gap : '\n');
  }

  return {
    configure, sanitize, readFormat, writeFormat, splitFrontMatter, split,
    sourceBox, renderForEditing, emptyParagraph, serialize
  };
})();
