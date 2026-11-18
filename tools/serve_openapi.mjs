import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { Marked } from 'marked';
import { gfmHeadingId, getHeadingList } from 'marked-gfm-heading-id';

const markdown = new Marked(gfmHeadingId(), { renderer: { html: () => '' } });

function escapeHtml(value) {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        character
      ],
  );
}

function renderContents(headings) {
  const roots = [];
  const parents = [];
  for (const [index, heading] of headings.entries()) {
    if (index === 0 && heading.level === 1) continue;
    while (parents.length && parents.at(-1).level >= heading.level)
      parents.pop();
    const item = { ...heading, children: [] };
    (parents.at(-1)?.children ?? roots).push(item);
    parents.push(item);
  }
  function list(items) {
    return `<ol>${items
      .map(
        ({ id, text, children }) =>
          `<li><a href="#${encodeURIComponent(id)}" data-heading-id="${escapeHtml(id)}">${text.replace(/<[^>]*>/g, '')}</a>${children.length ? list(children) : ''}</li>`,
      )
      .join('')}</ol>`;
  }
  return roots.length
    ? `<aside class="document-toc"><details id="document-toc" open><summary>本页目录</summary><div class="toc-panel"><div class="toc-search"><input id="toc-search" type="search" aria-label="搜索章节" aria-keyshortcuts="/" placeholder="按 / 搜索章节" aria-controls="toc-sections" autocomplete="off"><p id="toc-search-status" class="toc-status" role="status" aria-live="polite" hidden></p></div><nav class="toc-nav" id="toc-sections" aria-label="本页目录">${list(roots)}</nav></div></details></aside>`
    : '';
}

function renderMarkdown(source, version) {
  const content = markdown.parse(source);
  const headings = getHeadingList();
  const contents = renderContents(headings);
  const title =
    headings.find((heading) => heading.level === 1)?.raw ?? 'Remota 文档';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="markdown-version" content="${escapeHtml(version)}">
  <title>${escapeHtml(title)}</title>
  <script defer src="/__markdown_preview.js"></script>
  <style>
    :root {
      color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.75;
      --ink: light-dark(#1f2937, #e5e7eb); --muted: light-dark(#667085, #a0aec0);
      --line: light-dark(#d6dce8, #3a4457); --accent: light-dark(#245ac4, #91b7ff);
      --selected: light-dark(#eaf0fe, #1d2f4e);
    }
    body { margin: 0 auto; max-width: 1280px; padding: 24px; overflow-wrap: anywhere; color: var(--ink); }
    .document-nav { display: flex; gap: 24px; padding-bottom: 16px; border-bottom: 1px solid var(--line); }
    .document-layout { display: grid; grid-template-columns: 224px minmax(0, 1fr); gap: 40px; align-items: start; margin-top: 28px; }
    .without-toc { display: block; max-width: 960px; margin-inline: auto; }
    main { min-width: 0; }
    main > h1:first-child { margin-top: 0; }
    a { color: var(--accent); }
    a:focus-visible, summary:focus-visible, .toc-search input:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; }
    .document-toc { position: sticky; top: 24px; font-size: 14px; }
    .document-toc summary { padding: 4px 0 12px; font-weight: 650; cursor: pointer; }
    .document-toc summary::marker { color: var(--muted); }
    .toc-panel { display: flex; flex-direction: column; max-height: calc(100dvh - 100px); }
    .toc-search { flex-shrink: 0; padding: 4px 4px 12px; }
    .toc-search input { box-sizing: border-box; width: 100%; min-width: 0; padding: 8px 10px; border: 1px solid var(--line); border-radius: 4px; background: Canvas; color: var(--ink); font: inherit; }
    .toc-status { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
    .toc-nav { min-height: 0; overflow-y: auto; padding: 4px; scrollbar-width: thin; }
    .toc-nav ol { list-style: none; margin: 0; padding: 0; }
    .toc-nav ol ol { margin-left: 14px; border-left: 1px solid var(--line); padding-left: 8px; }
    .toc-nav a { display: block; padding: 6px 10px; margin: 2px 0; border-radius: 4px; color: var(--muted); text-decoration: none; line-height: 1.5; }
    .toc-nav a:hover, .toc-nav a[aria-current="location"] { background: var(--selected); color: var(--accent); }
    .toc-nav a[aria-current="location"] { font-weight: 650; }
    .toc-nav a[data-search-selected] { outline: 2px solid var(--accent); outline-offset: -2px; }
    .toc-nav mark { padding: 0; border-radius: 2px; background: light-dark(#ffe6a0, #6b4d12); color: light-dark(#493000, #fff1bc); }
    h1, h2, h3, h4, h5, h6 { line-height: 1.4; scroll-margin-top: 24px; }
    :target { background: light-dark(#fff0bd, #594915); outline: 8px solid light-dark(#fff0bd, #594915); }
    pre, code { font-family: ui-monospace, monospace; background: #8881; border-radius: 4px; }
    code { padding: 2px 5px; }
    pre { overflow-x: auto; padding: 16px; }
    pre code { padding: 0; background: none; }
    table { display: block; overflow-x: auto; border-collapse: collapse; }
    th, td { padding: 8px 12px; border: 1px solid #8885; }
    th { background: #8881; text-align: left; }
    blockquote { margin-left: 0; padding-left: 20px; border-left: 4px solid #8885; }
    img { max-width: 100%; }
    @media (max-width: 800px) {
      body { padding: 16px; }
      .document-layout { display: block; margin-top: 16px; }
      .document-toc { top: 0; z-index: 2; margin-bottom: 24px; background: Canvas; border-bottom: 1px solid var(--line); }
      .document-toc summary { padding: 12px 4px; }
      .toc-panel { position: absolute; top: 100%; inset-inline: 0; max-height: 55dvh; padding-bottom: 12px; background: Canvas; border-bottom: 1px solid var(--line); }
      main h1, main h2, main h3, main h4, main h5, main h6 { scroll-margin-top: 80px; }
    }
  </style>
</head>
<body>
  <nav class="document-nav" aria-label="文档导航"><a href="/">← OpenAPI</a><a href="/README.md">项目文档</a></nav>
  <div class="document-layout${contents ? '' : ' without-toc'}">
    ${contents}
    <main>${content}</main>
  </div>
</body>
</html>`;
}

function isDocument(path) {
  if (
    path.split('/').some((part) => part.startsWith('.') || part.includes(':'))
  )
    return false;
  return (
    path === 'README.md' ||
    /^docs\/.+\.(md|json)$/.test(path) ||
    path === 'api/http.generated.json'
  );
}

function proxy(req, res, target) {
  const upstream = request(target, { method: req.method }, (response) => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
    response.on('error', () => res.destroy());
  });
  upstream.on('error', () => {
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end('OpenAPI preview unavailable');
  });
  res.on('close', () => upstream.destroy());
  upstream.end();
}

export async function createPreviewServer(root, scalarUrl, port = 8080) {
  const directory = await realpath(root);
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end('Method not allowed');
      return;
    }
    try {
      const pathname = decodeURIComponent(
        new URL(req.url, 'http://localhost').pathname,
      );
      if (pathname === '/' || pathname === '/__watcher') {
        proxy(req, res, new URL(pathname, scalarUrl));
        return;
      }
      if (pathname === '/api/openapi.yaml') {
        res.writeHead(302, { Location: '/' }).end();
        return;
      }
      if (pathname === '/__markdown_preview.js') {
        const script = await readFile(
          new URL('./preview_markdown.js', import.meta.url),
        );
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
        });
        res.end(req.method === 'HEAD' ? undefined : script);
        return;
      }
      const name = pathname.slice(1);
      if (name.includes('\\') || name.includes('\0') || !isDocument(name)) {
        res.writeHead(404).end('Document not found');
        return;
      }
      const file = await realpath(resolve(directory, name));
      const actual = relative(directory, file);
      if (isAbsolute(actual) || !isDocument(actual.split(sep).join('/'))) {
        res.writeHead(404).end('Document not found');
        return;
      }
      const source = await readFile(file, 'utf8');
      const isMarkdown = name.endsWith('.md');
      const version = `W/"${createHash('sha256').update(source).digest('hex')}"`;
      if (isMarkdown) {
        res.setHeader('ETag', version);
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
        if (req.headers['if-none-match'] === version) {
          res.writeHead(304).end();
          return;
        }
      }
      const body =
        req.method === 'HEAD'
          ? undefined
          : isMarkdown
            ? renderMarkdown(source, version)
            : source;
      res.writeHead(200, {
        'Content-Type': isMarkdown
          ? 'text/html; charset=utf-8'
          : 'application/json; charset=utf-8',
      });
      res.end(body);
    } catch (error) {
      const status =
        error instanceof URIError
          ? 400
          : ['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)
            ? 404
            : 500;
      res
        .writeHead(status)
        .end(status === 400 ? 'Invalid URL' : 'Document unavailable');
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, 'localhost', done);
  });
  return {
    url: `http://localhost:${server.address().port}`,
    async close() {
      const closed = new Promise((done) => server.close(done));
      server.closeAllConnections();
      await closed;
    },
  };
}
