import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import {
  createPreviewDocument,
  encodeDocumentationUrls,
} from './preview_openapi.mjs';
import { createPreviewServer } from './serve_openapi.mjs';

test('encodes documentation links while preserving the source and Chinese content', () => {
  const source = {
    info: { title: '中文接口' },
    paths: {
      '/sessions': {
        get: {
          summary: '设备会话',
          externalDocs: {
            description: '查看会话说明',
            url: 'agent.md#设备会话',
          },
          example: { url: '保留示例中的中文' },
        },
      },
    },
  };
  const original = structuredClone(source);
  const result = encodeDocumentationUrls(source);
  assert.deepEqual(source, original);
  assert.equal(
    result.paths['/sessions'].get.externalDocs.url,
    'agent.md#%E8%AE%BE%E5%A4%87%E4%BC%9A%E8%AF%9D',
  );
  assert.equal(result.info.title, '中文接口');
  assert.equal(result.paths['/sessions'].get.summary, '设备会话');
  assert.equal(
    result.paths['/sessions'].get.externalDocs.description,
    '查看会话说明',
  );
  assert.deepEqual(
    result.paths['/sessions'].get.example,
    original.paths['/sessions'].get.example,
  );
});

test('preserves existing escapes and URI separators without double encoding', () => {
  const source = {
    externalDocs: { url: 'docs/a%20b.md?lang=zh#%E8%AE%BE%E5%A4%87-更新' },
  };
  const result = encodeDocumentationUrls(source);
  assert.equal(
    result.externalDocs.url,
    'docs/a%20b.md?lang=zh#%E8%AE%BE%E5%A4%87-%E6%9B%B4%E6%96%B0',
  );
  assert.deepEqual(encodeDocumentationUrls(result), result);
  assert.equal(
    decodeURIComponent(result.externalDocs.url),
    'docs/a b.md?lang=zh#设备-更新',
  );
});

test('encodes documentation links in nested objects and arrays', () => {
  const source = {
    tags: [{ name: '设备', externalDocs: { url: 'agent.md#🔧工具' } }],
    components: {
      schemas: { Session: { externalDocs: { url: 'agent.md#会话' } } },
    },
  };
  const result = encodeDocumentationUrls(source);
  assert.equal(
    decodeURIComponent(result.tags[0].externalDocs.url),
    'agent.md#🔧工具',
  );
  assert.match(result.tags[0].externalDocs.url, /^[\x00-\x7f]*$/);
  assert.match(
    result.components.schemas.Session.externalDocs.url,
    /^[\x00-\x7f]*$/,
  );
});

test('rebuilds watched sources without writing them, recovers from errors, and cleans up', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'remota-openapi-test-'));
  const entry = join(root, 'api/openapi.yaml');
  const part = join(root, 'api/paths/agent.yaml');
  const schema = join(root, 'docs/contracts/schemas/messages.schema.json');
  await mkdir(dirname(part), { recursive: true });
  await mkdir(dirname(schema), { recursive: true });
  await writeFile(
    entry,
    JSON.stringify({ externalDocs: { url: 'agent.md#设备会话' } }),
  );
  await writeFile(part, JSON.stringify({ summary: '初始操作' }));
  await writeFile(schema, JSON.stringify({ title: '初始模型' }));

  const errors = [];
  let preview;
  t.after(async () => {
    if (preview) await preview.close();
    assert.equal(dirname(root), resolve(tmpdir()));
    assert.ok(basename(root).startsWith('remota-openapi-test-'));
    await rm(root, { recursive: true, force: true });
  });

  const snapshot = async () =>
    Promise.all(
      [entry, part, schema].map(async (file) => ({
        content: await readFile(file, 'utf8'),
        modified: (await stat(file, { bigint: true })).mtimeNs,
      })),
    );
  const before = await snapshot();
  preview = await createPreviewDocument(
    root,
    async (output) => {
      const document = JSON.parse(await readFile(entry, 'utf8'));
      document.part = JSON.parse(await readFile(part, 'utf8'));
      document.schema = JSON.parse(await readFile(schema, 'utf8'));
      await writeFile(output, JSON.stringify(document));
    },
    { onError: (message) => errors.push(message) },
  );
  const readPreview = async () =>
    JSON.parse(await readFile(preview.file, 'utf8'));
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await predicate()) return;
      await delay(25);
    }
    assert.fail('Preview did not update after a source change');
  };

  assert.deepEqual(await snapshot(), before);
  assert.equal(
    (await readPreview()).externalDocs.url,
    'agent.md#%E8%AE%BE%E5%A4%87%E4%BC%9A%E8%AF%9D',
  );

  await writeFile(part, JSON.stringify({ summary: '更新操作' }));
  await waitFor(async () => (await readPreview()).part.summary === '更新操作');
  await writeFile(schema, JSON.stringify({ title: '更新模型' }));
  await waitFor(async () => (await readPreview()).schema.title === '更新模型');
  await writeFile(
    entry,
    JSON.stringify({ externalDocs: { url: 'agent.md#降权和结束' } }),
  );
  await waitFor(
    async () =>
      decodeURIComponent((await readPreview()).externalDocs.url) ===
      'agent.md#降权和结束',
  );

  const lastValid = await readFile(preview.file, 'utf8');
  await writeFile(part, '{');
  await waitFor(() => errors.length > 0);
  assert.equal(await readFile(preview.file, 'utf8'), lastValid);
  await writeFile(part, JSON.stringify({ summary: '恢复操作' }));
  await waitFor(async () => (await readPreview()).part.summary === '恢复操作');

  const afterEdits = await snapshot();
  const directory = dirname(preview.file);
  await preview.close();
  preview = undefined;
  assert.deepEqual(await snapshot(), afterEdits);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

async function documentFixture(t) {
  const temporary = await mkdtemp(join(tmpdir(), 'remota-docs-test-'));
  const root = join(temporary, 'repo');
  let backend;
  let preview;
  t.after(async () => {
    await preview?.close();
    if (backend) {
      const closed = new Promise((done) => backend.close(done));
      backend.closeAllConnections();
      await closed;
    }
    assert.equal(dirname(temporary), resolve(tmpdir()));
    assert.ok(basename(temporary).startsWith('remota-docs-test-'));
    await rm(temporary, { recursive: true, force: true });
  });
  await mkdir(join(root, 'docs/contracts/schemas'), { recursive: true });
  await mkdir(join(root, 'api'));
  const source = [
    '# 中文契约',
    '',
    '## HTTP 与 JSON',
    '',
    '[设备通道](agent.md#设备会话)',
    '',
    '| 参数 | 说明 |',
    '| --- | --- |',
    '| name | 名称 |',
    '',
    '```json',
    '{"html":"<tag>"}',
    '```',
    '',
    '## **设备**会话',
    '',
    '## 设备会话',
    '',
    '<script>window.unwanted = true</script>',
    '',
  ].join('\n');
  await writeFile(join(root, 'README.md'), '# 项目文档\n');
  await writeFile(join(root, 'docs/contracts/README.md'), source);
  await writeFile(
    join(root, 'docs/contracts/agent.md'),
    '# 设备通道\n\n## 设备会话\n',
  );
  await writeFile(join(root, 'docs/中文 文档.md'), '# 中文文件名\n');
  await writeFile(
    join(root, 'docs/contracts/schemas/messages.schema.json'),
    '{"title":"消息"}\n',
  );
  await writeFile(join(root, 'api/openapi.yaml'), 'openapi: 3.1.2\n');
  backend = createServer((req, res) => {
    if (req.url === '/__watcher') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: file modified\n\n');
    } else {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'X-Scalar': 'preview',
      });
      res.end('<h1>Scalar preview</h1>');
    }
  });
  await new Promise((done) => backend.listen(0, 'localhost', done));
  preview = await createPreviewServer(
    root,
    `http://localhost:${backend.address().port}`,
    0,
  );
  return { root, temporary, source, url: preview.url };
}

test('serves Markdown with Chinese anchors and relative links without modifying source files', async (t) => {
  const { root, source, url } = await documentFixture(t);
  const file = join(root, 'docs/contracts/README.md');
  const snapshot = async () => ({
    source: await readFile(file, 'utf8'),
    modified: (await stat(file, { bigint: true })).mtimeNs,
    openapi: await readFile(join(root, 'api/openapi.yaml'), 'utf8'),
  });
  const before = await snapshot();
  const response = await fetch(`${url}/docs/contracts/README.md#http-与-json`);
  assert.equal(response.status, 200);
  assert.match(
    response.headers.get('content-type'),
    /^text\/html; charset=utf-8$/,
  );
  assert.match(
    response.headers.get('content-security-policy'),
    /default-src 'none'/,
  );
  assert.match(
    response.headers.get('content-security-policy'),
    /script-src 'self'; connect-src 'self'/,
  );
  const html = await response.text();
  assert.match(response.headers.get('etag'), /^W\/"[a-f0-9]{64}"$/);
  assert.match(
    html,
    /name="markdown-version" content="W\/&quot;[a-f0-9]{64}&quot;"/,
  );
  assert.match(html, /<script defer src="\/__markdown_preview\.js"><\/script>/);
  assert.match(html, /id="toc-search" type="search" aria-label="搜索章节"/);
  assert.match(html, /aria-keyshortcuts="\/"/);
  assert.match(html, /placeholder="按 \/ 搜索章节"/);
  assert.match(html, /aria-controls="toc-sections"/);
  assert.match(html, /<h2 id="http-与-json">HTTP 与 JSON<\/h2>/);
  assert.match(html, /<h2 id="设备会话"><strong>设备<\/strong>会话<\/h2>/);
  assert.match(html, /<h2 id="设备会话-1">设备会话<\/h2>/);
  const link = html.match(/href="(agent\.md#[^"]+)"/)?.[1];
  assert.equal(decodeURIComponent(link), 'agent.md#设备会话');
  assert.match(html, /<table>/);
  assert.match(html, /&lt;tag&gt;/);
  assert.doesNotMatch(html, /<script>|window\.unwanted/);
  assert.match(html, /href="\/">← OpenAPI/);
  assert.equal((await fetch(`${url}/README.md`)).status, 200);
  assert.equal((await fetch(`${url}/docs/中文%20文档.md`)).status, 200);
  const json = await fetch(
    `${url}/docs/contracts/schemas/messages.schema.json`,
  );
  assert.match(json.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await json.json(), { title: '消息' });
  const back = await fetch(`${url}/api/openapi.yaml`, { redirect: 'manual' });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/');
  const head = await fetch(`${url}/docs/contracts/README.md`, {
    method: 'HEAD',
  });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const script = await fetch(`${url}/__markdown_preview.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /^text\/javascript/);
  assert.equal(
    await script.text(),
    await readFile(new URL('./preview_markdown.js', import.meta.url), 'utf8'),
  );
  assert.deepEqual(await snapshot(), before);
  await writeFile(file, `${source}\n## 新增说明\n`);
  assert.match(
    await (await fetch(`${url}/docs/contracts/README.md`)).text(),
    /id="新增说明"/,
  );
});

test('builds a nested contents list using the rendered Chinese heading ids and updates it after edits', async (t) => {
  const { root, url } = await documentFixture(t);
  const file = join(root, 'docs/contracts/README.md');
  const source = [
    '# 目录测试',
    '## 设备会话',
    '#### 详细步骤',
    '### 更新会话',
    '## 设备会话',
    '## `<设备>` 与 **会话**',
    '## [带链接的章节](https://example.test/)',
    '```markdown',
    '## 不应出现在目录',
    '```',
  ].join('\n');
  await writeFile(file, source);
  const html = await (await fetch(`${url}/docs/contracts/README.md`)).text();
  const contents = html.match(
    /<nav class="toc-nav"[^>]*>([\s\S]*?)<\/nav>/,
  )?.[1];
  assert.ok(contents);
  const ids = [...contents.matchAll(/href="#([^"]+)"/g)].map((match) =>
    decodeURIComponent(match[1]),
  );
  assert.deepEqual(ids, [
    '设备会话',
    '详细步骤',
    '更新会话',
    '设备会话-1',
    '设备-与-会话',
    '带链接的章节',
  ]);
  for (const id of ids) assert.ok(html.includes(`id="${id}"`), id);
  assert.match(
    contents,
    /data-heading-id="设备会话">设备会话<\/a><ol><li>.*data-heading-id="详细步骤">详细步骤<\/a><\/li><li>.*data-heading-id="更新会话">更新会话<\/a><\/li><\/ol><\/li>/,
  );
  assert.match(contents, /&lt;设备&gt; 与 会话<\/a>/);
  assert.doesNotMatch(
    contents,
    /<strong>|<code>|https:|不应出现在目录|目录测试/,
  );
  assert.equal(await readFile(file, 'utf8'), source);

  await writeFile(file, `${source}\n### 新增子章节\n`);
  const updated = await (await fetch(`${url}/docs/contracts/README.md`)).text();
  assert.match(updated, /data-heading-id="新增子章节">新增子章节<\/a>/);
  assert.match(updated, /<h3 id="新增子章节">新增子章节<\/h3>/);
  await writeFile(file, '# 只有标题\n\n没有章节。\n');
  const short = await (await fetch(`${url}/docs/contracts/README.md`)).text();
  assert.doesNotMatch(short, /aria-label="本页目录"/);
  assert.match(short, /class="document-layout without-toc"/);
});

test('checks Markdown content versions across edits and atomic saves without changing sources', async (t) => {
  const { root, url } = await documentFixture(t);
  const file = join(root, 'docs/中文 文档.md');
  const target = `${url}/docs/中文%20文档.md`;
  const before = {
    content: await readFile(file, 'utf8'),
    modified: (await stat(file, { bigint: true })).mtimeNs,
  };
  const version = (await fetch(target, { method: 'HEAD' })).headers.get('etag');
  const unchanged = await fetch(target, {
    method: 'HEAD',
    headers: { 'If-None-Match': version },
  });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), version);
  assert.equal(await unchanged.text(), '');
  assert.deepEqual(
    {
      content: await readFile(file, 'utf8'),
      modified: (await stat(file, { bigint: true })).mtimeNs,
    },
    before,
  );

  await writeFile(join(root, 'README.md'), '# 修改另一篇文档\n');
  await utimes(file, new Date(), new Date());
  assert.equal(
    (
      await fetch(target, {
        method: 'HEAD',
        headers: { 'If-None-Match': version },
      })
    ).status,
    304,
  );

  await writeFile(file, '# 普通保存\n');
  const edited = await fetch(target, {
    method: 'HEAD',
    headers: { 'If-None-Match': version },
  });
  assert.equal(edited.status, 200);
  assert.notEqual(edited.headers.get('etag'), version);

  const staging = join(root, 'docs/saving.md');
  await writeFile(staging, '# 替换文件保存\n');
  await rename(staging, file);
  const replaced = await fetch(target, {
    method: 'HEAD',
    headers: { 'If-None-Match': edited.headers.get('etag') },
  });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.headers.get('etag'), edited.headers.get('etag'));
  const content = await fetch(target);
  assert.equal(content.headers.get('etag'), replaced.headers.get('etag'));
  assert.match(
    await content.text(),
    /<h1 id="替换文件保存">替换文件保存<\/h1>/,
  );
  assert.equal(await readFile(file, 'utf8'), '# 替换文件保存\n');
});

test('keeps documentation routes inside the allowlist and rejects writes and malformed paths', async (t) => {
  const { root, temporary, url } = await documentFixture(t);
  const outside = join(temporary, 'outside');
  await mkdir(outside);
  await writeFile(
    join(outside, 'private.md'),
    'fixture outside the repository',
  );
  await symlink(
    outside,
    join(root, 'docs/escape'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const status = (path) =>
    new Promise((done, fail) => {
      const req = request(url, { path }, (res) => {
        res.resume();
        res.on('end', () => done(res.statusCode));
      });
      req.on('error', fail);
      req.end();
    });
  for (const path of [
    '/docs/missing.md',
    '/package.json',
    '/.git/config',
    '/docs/.hidden.md',
    '/docs/../private.md',
    '/docs/%2e%2e%2fprivate.md',
    '/docs/%5cescape/private.md',
    '/docs/escape/private.md',
    '/docs/contracts/README.md:$DATA',
  ]) {
    assert.equal(await status(path), 404, path);
  }
  assert.equal(await status('/docs/%ZZ.md'), 400);
  const response = await fetch(`${url}/docs/contracts/README.md`, {
    method: 'POST',
    body: 'edit',
  });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET, HEAD');
});

test('proxies the OpenAPI page and streams watch events without buffering', async (t) => {
  const { url } = await documentFixture(t);
  const page = await fetch(url);
  assert.equal(page.headers.get('x-scalar'), 'preview');
  assert.equal(await page.text(), '<h1>Scalar preview</h1>');
  const controller = new AbortController();
  t.after(() => controller.abort());
  const events = await fetch(`${url}/__watcher`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]),
  });
  assert.equal(events.headers.get('content-type'), 'text/event-stream');
  const { value } = await events.body.getReader().read();
  assert.equal(new TextDecoder().decode(value), 'data: file modified\n\n');
  controller.abort();
});

test('Markdown client retries failed checks, refreshes changed content, and preserves the reading position', async () => {
  const script = await readFile(
    new URL('./preview_markdown.js', import.meta.url),
    'utf8',
  );
  const storage = new Map();
  const href = 'http://localhost:8080/docs/中文.md#中文锚点';
  let response = new Response(null, {
    status: 304,
    headers: { ETag: 'W/"initial"' },
  });
  let networkError = false;
  const requests = [];
  function openPage(version, headingTop, scrollY) {
    let check;
    let reloads = 0;
    const frames = [];
    const listeners = {};
    const history = { scrollRestoration: 'auto' };
    const window = {
      scrollX: 0,
      scrollY,
      addEventListener: (event, callback) => {
        listeners[event] = callback;
      },
      scrollTo: (x, y) => {
        window.scrollX = x;
        window.scrollY = y;
      },
    };
    const heading = {
      id: '中文锚点',
      getBoundingClientRect: () => ({ top: headingTop - window.scrollY }),
    };
    const document = {
      hidden: false,
      querySelector: () => ({ content: version }),
      querySelectorAll: () => [heading],
      getElementById: (id) => (id === heading.id ? heading : null),
      addEventListener: (event, callback) => {
        listeners[event] = callback;
      },
    };
    const location = {
      href,
      reload: () => {
        reloads++;
      },
    };
    runInNewContext(script, {
      document,
      window,
      location,
      history,
      requestAnimationFrame: (callback) => frames.push(callback),
      setInterval: (callback) => {
        check = callback;
      },
      sessionStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      fetch: async (url, options) => {
        requests.push({
          url,
          method: options.method,
          version: options.headers['If-None-Match'],
        });
        if (networkError) throw new Error('Preview restarting');
        return response;
      },
    });
    return {
      check: () => check(),
      document,
      location,
      window,
      history,
      reloads: () => reloads,
      visibilityChanged: () => listeners.visibilitychange(),
      show() {
        listeners.pageshow();
        if (history.scrollRestoration === 'auto') window.scrollY = scrollY;
        frames.forEach((callback) => callback());
      },
    };
  }

  const page = openPage('W/"initial"', 500, 680);
  await page.check();
  assert.deepEqual(requests[0], {
    url: href,
    method: 'HEAD',
    version: 'W/"initial"',
  });
  assert.equal(page.reloads(), 0);
  networkError = true;
  await page.check();
  networkError = false;
  response = new Response(null, { status: 404 });
  await page.check();
  assert.equal(page.reloads(), 0);

  response = new Response(null, {
    status: 200,
    headers: { ETag: 'W/"updated"' },
  });
  page.document.hidden = true;
  const previousRequests = requests.length;
  await page.check();
  assert.equal(requests.length, previousRequests);
  page.document.hidden = false;
  await page.visibilityChanged();
  assert.equal(page.reloads(), 1);
  await page.check();
  assert.equal(page.reloads(), 1);

  const refreshed = openPage('W/"updated"', 620, 680);
  refreshed.show();
  assert.equal(refreshed.window.scrollY, 800);
  assert.equal(refreshed.history.scrollRestoration, 'auto');
  assert.equal(refreshed.location.href, href);
  assert.equal(storage.size, 0);
});

async function contentsClient(
  storage = new Map(),
  version = 'W/"example"',
  narrowViewport = false,
) {
  const script = await readFile(
    new URL('./preview_markdown.js', import.meta.url),
    'utf8',
  );
  const frames = [];
  let check;
  let reloads = 0;
  const events = new Map();
  const on = (name, handler) =>
    events.set(name, [...(events.get(name) ?? []), handler]);
  const emit = (name, event) =>
    (events.get(name) ?? []).forEach((handler) => handler(event));
  const flush = () => {
    while (frames.length) frames.shift()();
  };
  const narrow = {
    matches: narrowViewport,
    addEventListener: (name, handler) => on(`media:${name}`, handler),
  };
  const window = {
    scrollX: 0,
    scrollY: 0,
    innerHeight: 300,
    addEventListener: on,
    scrollTo: (x, y) => {
      window.scrollX = x;
      window.scrollY = y;
      emit('scroll');
    },
  };
  const navigation = {
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 40, bottom: 160, height: 120 }),
  };
  const ids = ['设备会话', '设备会话-1', '子章节', '末章'];
  const labels = ['设备会话', '设备会话', '子章节 API', '末章'];
  const items = ids.map(() => ({
    hidden: false,
    parentElement: { closest: () => null },
  }));
  items[2].parentElement.closest = () => items[1];
  const clicked = [];
  const focus = { element: undefined };
  const search = {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'none',
    focus: (options) => {
      focus.element = search;
      if (!options?.preventScroll) window.scrollY = 0;
    },
    select: () => {
      search.selectionStart = 0;
      search.selectionEnd = search.value.length;
    },
    setSelectionRange: (start, end, direction) => {
      search.selectionStart = start;
      search.selectionEnd = end;
      search.selectionDirection = direction;
    },
    closest: (selector) =>
      selector
        .split(',')
        .map((part) => part.trim())
        .includes('input')
        ? search
        : null,
    addEventListener: (name, handler) => on(`search:${name}`, handler),
  };
  const status = { hidden: true, textContent: '' };
  const tops = [100, 600, 1100, 1730];
  const headings = ids.map((id, index) => {
    const attributes = new Map();
    return {
      id,
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: (name) => attributes.get(name),
      focus(options) {
        focus.element = this;
        if (!options?.preventScroll) window.scrollY = tops[index];
      },
      getBoundingClientRect: () => ({ top: tops[index] - window.scrollY }),
    };
  });
  const links = ids.map((id, index) => {
    const attributes = new Map();
    let nodes = [labels[index]];
    return {
      dataset: { headingId: id },
      get textContent() {
        return nodes
          .map((node) => (typeof node === 'string' ? node : node.textContent))
          .join('');
      },
      set textContent(value) {
        nodes = [value];
      },
      get children() {
        return nodes.filter((node) => typeof node !== 'string');
      },
      replaceChildren: (...children) => {
        nodes = children;
      },
      closest: () => items[index],
      click: () => clicked.push(id),
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
      getAttribute: (name) => attributes.get(name),
      getBoundingClientRect: () => {
        const visibleIndex = items
          .slice(0, index)
          .filter((item) => !item.hidden).length;
        return {
          top: 48 + visibleIndex * 60 - navigation.scrollTop,
          bottom: 84 + visibleIndex * 60 - navigation.scrollTop,
          height: 36,
        };
      },
    };
  });
  const contents = {
    open: true,
    querySelector: () => navigation,
    querySelectorAll: () => links,
    addEventListener: (name, handler) => on(`contents:${name}`, handler),
  };
  const location = {
    href: 'http://localhost:8080/docs/example.md#末章',
    hash: '#末章',
    reload: () => {
      reloads++;
    },
  };
  runInNewContext(script, {
    window,
    location,
    history: { scrollRestoration: 'auto' },
    document: {
      get activeElement() {
        return focus.element;
      },
      documentElement: { scrollHeight: 1900 },
      querySelector: () => ({ content: version }),
      querySelectorAll: () => headings,
      createElement: (tag) => ({ tagName: tag.toUpperCase(), textContent: '' }),
      getElementById: (id) =>
        id === 'document-toc'
          ? contents
          : id === 'toc-search'
            ? search
            : id === 'toc-search-status'
              ? status
              : headings.find((heading) => heading.id === id),
      addEventListener: on,
    },
    matchMedia: () => narrow,
    getComputedStyle: () => ({
      scrollMarginTop: narrow.matches ? '80px' : '24px',
    }),
    requestAnimationFrame: (callback) => frames.push(callback),
    setInterval: (callback) => {
      check = callback;
    },
    fetch: async () =>
      new Response(null, { status: 200, headers: { ETag: 'W/"updated"' } }),
    sessionStorage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  });
  return {
    window,
    navigation,
    narrow,
    contents,
    location,
    links,
    headings,
    ids,
    items,
    search,
    focus,
    status,
    clicked,
    flush,
    emit,
    check: () => check(),
    reloads: () => reloads,
  };
}

test('scrolling selects the current section and reveals its contents entry without moving the article', async () => {
  const {
    window,
    navigation,
    narrow,
    contents,
    location,
    links,
    ids,
    flush,
    emit,
  } = await contentsClient();
  function assertCurrent(id) {
    assert.deepEqual(
      links
        .filter((link) => link.getAttribute('aria-current') === 'location')
        .map((link) => link.dataset.headingId),
      [id],
    );
  }
  function assertVisible(id) {
    const rect = links[ids.indexOf(id)].getBoundingClientRect();
    assert.ok(
      rect.top >= 48 && rect.bottom <= 152,
      `${id} must stay inside the contents viewport`,
    );
  }
  function scrollTo(y) {
    window.scrollY = y;
    emit('scroll');
    flush();
    assert.equal(window.scrollY, y);
  }

  flush();
  assertCurrent('设备会话');
  scrollTo(576);
  assertCurrent('设备会话-1');
  assertVisible('设备会话-1');
  scrollTo(1076);
  assertCurrent('子章节');
  assertVisible('子章节');
  scrollTo(1600);
  assertCurrent('末章');
  assertVisible('末章');
  assert.ok(navigation.scrollTop > 0);
  scrollTo(0);
  assertCurrent('设备会话');
  assertVisible('设备会话');
  assert.equal(location.hash, '#末章');

  narrow.matches = true;
  emit('media:change');
  flush();
  assert.equal(contents.open, false);
  scrollTo(1020);
  assertCurrent('子章节');
  navigation.scrollTop = 0;
  contents.open = true;
  emit('contents:toggle');
  assertVisible('子章节');
  assert.equal(window.scrollY, 1020);
  emit('contents:click', { target: { closest: () => links[2] } });
  assert.equal(contents.open, false);
});

test('contents search filters headings with their parents and supports keyboard navigation and clearing', async () => {
  const page = await contentsClient();
  page.flush();
  page.search.value = '  子章节 aPi  ';
  page.emit('search:input');
  assert.deepEqual(
    page.items.map((item) => item.hidden),
    [true, false, false, true],
  );
  assert.equal(page.status.textContent, '匹配 1 个章节');
  page.window.scrollY = 1600;
  page.emit('scroll');
  page.flush();
  assert.equal(page.navigation.scrollTop, 0);
  assert.equal(page.window.scrollY, 1600);
  assert.equal(page.links[3].getAttribute('aria-current'), 'location');

  const key = (value, isComposing = false) =>
    page.emit('search:keydown', {
      key: value,
      isComposing,
      preventDefault() {},
    });
  key('Enter', true);
  assert.deepEqual(page.clicked, []);
  key('Enter');
  assert.deepEqual(page.clicked, ['子章节']);

  page.search.value = '设备';
  page.emit('search:input');
  assert.deepEqual(
    page.items.map((item) => item.hidden),
    [false, false, true, true],
  );
  assert.equal(page.status.textContent, '匹配 2 个章节');
  page.search.value = '[不存在]';
  page.emit('search:input');
  assert.ok(page.items.every((item) => item.hidden));
  assert.equal(page.status.textContent, '没有匹配的章节');
  key('Enter');
  assert.deepEqual(page.clicked, ['子章节']);
  key('Escape');
  assert.equal(page.search.value, '');
  assert.ok(page.items.every((item) => !item.hidden));
  assert.equal(page.status.hidden, true);
  assert.ok(page.navigation.scrollTop > 0);
  assert.equal(page.window.scrollY, 1600);
});

test('Enter focuses its heading and Escape clears before returning to the current reading section', async () => {
  for (const narrow of [false, true]) {
    const page = await contentsClient();
    page.narrow.matches = narrow;
    page.emit('media:change');
    page.window.scrollY = 1076;
    page.emit('scroll');
    page.flush();
    page.contents.open = true;
    page.search.focus({ preventScroll: true });
    page.search.value = '设备';
    page.emit('search:input');
    const key = (value, isComposing = false) =>
      page.emit('search:keydown', {
        key: value,
        isComposing,
        preventDefault() {},
      });

    key('ArrowDown');
    key('Enter', true);
    assert.equal(page.focus.element, page.search);
    assert.equal(page.contents.open, true);
    key('Enter');
    assert.deepEqual(page.clicked, ['设备会话-1']);
    assert.equal(page.focus.element, page.headings[1]);
    assert.equal(page.headings[1].getAttribute('tabindex'), '-1');
    assert.equal(page.contents.open, !narrow);
    assert.equal(page.window.scrollY, 1076);

    page.contents.open = true;
    page.search.focus({ preventScroll: true });
    key('Escape', true);
    assert.equal(page.search.value, '设备');
    key('Escape');
    assert.equal(page.search.value, '');
    assert.equal(page.focus.element, page.search);
    assert.equal(page.contents.open, true);
    assert.ok(page.items.every((item) => !item.hidden));
    key('Escape', true);
    assert.equal(page.focus.element, page.search);
    key('Escape');
    assert.equal(page.focus.element, page.headings[2]);
    assert.equal(page.headings[2].getAttribute('tabindex'), '-1');
    assert.equal(page.contents.open, !narrow);
    assert.equal(page.window.scrollY, 1076);
  }
});

test('automatic Markdown refresh restores search focus, cursor selection, expanded contents and reading position', async () => {
  for (const narrow of [false, true]) {
    const storage = new Map();
    const page = await contentsClient(storage, 'W/"example"', narrow);
    page.flush();
    page.window.scrollY = 1076;
    page.emit('scroll');
    page.flush();
    page.contents.open = true;
    page.search.value = 'API';
    page.emit('search:input');
    page.search.focus({ preventScroll: true });
    page.search.setSelectionRange(1, 2, 'backward');
    await page.check();
    assert.equal(page.reloads(), 1);

    const refreshed = await contentsClient(storage, 'W/"updated"', narrow);
    refreshed.emit('pageshow');
    refreshed.flush();
    assert.equal(refreshed.search.value, 'API');
    assert.deepEqual(
      refreshed.links[2].children.map((node) => node.textContent),
      ['API'],
    );
    assert.deepEqual(
      refreshed.items.map((item) => item.hidden),
      [true, false, false, true],
    );
    assert.equal(refreshed.contents.open, true);
    assert.equal(refreshed.focus.element, refreshed.search);
    assert.equal(refreshed.search.selectionStart, 1);
    assert.equal(refreshed.search.selectionEnd, 2);
    assert.equal(refreshed.search.selectionDirection, 'backward');
    assert.equal(refreshed.window.scrollY, 1076);
    assert.equal(storage.size, 0);
  }
});

test('automatic refresh keeps collapsed contents and does not focus an inactive search', async () => {
  for (const narrow of [false, true]) {
    const storage = new Map();
    const page = await contentsClient(storage, 'W/"example"', narrow);
    page.contents.open = false;
    page.search.value = '设备';
    page.emit('search:input');
    page.search.setSelectionRange(1, 1, 'none');
    await page.check();

    const refreshed = await contentsClient(storage, 'W/"updated"', narrow);
    refreshed.emit('pageshow');
    refreshed.flush();
    assert.equal(refreshed.contents.open, false);
    assert.equal(refreshed.focus.element, undefined);
    assert.equal(refreshed.search.selectionStart, 1);
    assert.equal(refreshed.search.selectionEnd, 1);
  }
});

test('automatic refresh waits for composition even when it starts during a version request', async () => {
  for (const duringRequest of [false, true]) {
    const storage = new Map();
    const page = await contentsClient(storage);
    page.search.focus({ preventScroll: true });
    page.search.value = 'shebei';
    const pending = duringRequest ? page.check() : undefined;
    page.emit('search:compositionstart');
    await pending;
    await page.check();
    assert.equal(page.reloads(), 0);
    assert.equal(storage.size, 0);

    page.emit('search:compositionend');
    assert.equal(page.reloads(), 0);
    page.search.value = '设备';
    page.emit('search:input');
    page.search.setSelectionRange(2, 2, 'none');
    await page.check();
    assert.equal(page.reloads(), 1);

    const refreshed = await contentsClient(storage, 'W/"updated"');
    refreshed.emit('pageshow');
    refreshed.flush();
    assert.equal(refreshed.search.value, '设备');
    assert.equal(refreshed.focus.element, refreshed.search);
    assert.equal(refreshed.search.selectionStart, 2);
    assert.equal(refreshed.search.selectionEnd, 2);
  }
});

test('highlights all literal keyword matches without changing labels, links, or Unicode characters', async () => {
  const page = await contentsClient();
  page.flush();
  const link = page.links[2];
  link.setAttribute('href', '#子章节');
  const cases = [
    {
      text: '设备会话 API / api / Api',
      query: '会话 aPi',
      marks: ['会话', 'API', 'api', 'Api'],
    },
    { text: 'abab ABAB', query: 'aba bab', marks: ['abab', 'ABAB'] },
    { text: 'API / API', query: 'api api', marks: ['API', 'API'] },
    {
      text: '[a+b] <script>alert(1)</script>',
      query: '[a+b] <script>',
      marks: ['[a+b]', '<script>'],
    },
    { text: 'İstanbul 🔧设备会话', query: 'i 会话', marks: ['İ', '会话'] },
    { text: '🔧设备与🔧会话', query: '🔧', marks: ['🔧', '🔧'] },
  ];
  for (const { text, query, marks } of cases) {
    link.textContent = text;
    page.search.value = query;
    page.emit('search:input');
    assert.equal(link.textContent, text);
    assert.deepEqual(
      link.children.map((node) => node.textContent),
      marks,
      query,
    );
    assert.ok(link.children.every((node) => node.tagName === 'MARK'));
    assert.equal(link.getAttribute('href'), '#子章节');
    assert.equal(link.dataset.headingId, '子章节');
    page.search.value = '';
    page.emit('search:input');
    assert.equal(link.children.length, 0);
    assert.equal(link.textContent, text);
  }
});

test('arrow keys choose only matching results, wrap at the edges, and keep selection separate from reading', async () => {
  const page = await contentsClient();
  page.flush();
  const selected = () =>
    page.links
      .filter((link) => link.getAttribute('data-search-selected') === 'true')
      .map((link) => link.dataset.headingId);
  const key = (value, isComposing = false) =>
    page.emit('search:keydown', {
      key: value,
      isComposing,
      preventDefault() {},
    });
  page.search.value = '设备';
  page.emit('search:input');
  assert.deepEqual(selected(), ['设备会话']);
  key('ArrowDown', true);
  key('Enter', true);
  assert.deepEqual(selected(), ['设备会话']);
  assert.deepEqual(page.clicked, []);
  key('ArrowDown');
  assert.deepEqual(selected(), ['设备会话-1']);
  assert.equal(page.status.textContent, '第 2/2 项：设备会话');
  key('Enter');
  assert.deepEqual(page.clicked, ['设备会话-1']);
  key('ArrowDown');
  assert.deepEqual(selected(), ['设备会话']);
  key('ArrowUp');
  assert.deepEqual(selected(), ['设备会话-1']);

  page.search.value = 'API';
  page.emit('search:input');
  key('ArrowDown');
  key('ArrowUp');
  assert.deepEqual(selected(), ['子章节']);
  key('Enter');
  assert.deepEqual(page.clicked, ['设备会话-1', '子章节']);

  page.search.value = '不存在';
  page.emit('search:input');
  key('ArrowDown');
  key('ArrowUp');
  key('Enter');
  assert.deepEqual(selected(), []);
  assert.equal(page.clicked.length, 2);
  key('Escape');
  assert.deepEqual(selected(), []);
  key('ArrowUp');
  assert.deepEqual(selected(), ['末章']);
  assert.equal(page.links[0].getAttribute('aria-current'), 'location');
  const rect = page.links[3].getBoundingClientRect();
  assert.ok(rect.top >= 48 && rect.bottom <= 152);
  assert.equal(page.window.scrollY, 0);

  page.window.scrollY = 1076;
  page.emit('scroll');
  page.flush();
  assert.deepEqual(selected(), []);
  assert.equal(page.links[2].getAttribute('aria-current'), 'location');
  assert.equal(page.status.hidden, true);

  page.search.value = '设备';
  page.emit('search:input');
  page.emit('contents:click', { target: { closest: () => page.links[1] } });
  assert.deepEqual(selected(), ['设备会话-1']);
});

test('automatic refresh restores the chosen search result for Enter navigation', async () => {
  const storage = new Map();
  const page = await contentsClient(storage);
  page.flush();
  page.window.scrollY = 576;
  page.emit('scroll');
  page.flush();
  page.search.value = '设备';
  page.emit('search:input');
  page.emit('search:keydown', { key: 'ArrowDown', preventDefault() {} });
  await page.check();

  const refreshed = await contentsClient(storage, 'W/"updated"');
  refreshed.emit('pageshow');
  refreshed.flush();
  assert.equal(refreshed.search.value, '设备');
  assert.equal(refreshed.links[1].getAttribute('data-search-selected'), 'true');
  assert.equal(refreshed.focus.element, undefined);
  assert.equal(refreshed.window.scrollY, 576);
  refreshed.emit('search:keydown', { key: 'Enter', preventDefault() {} });
  assert.deepEqual(refreshed.clicked, ['设备会话-1']);
});

test('slash expands and focuses contents search without interrupting text editing or modified keys', async () => {
  const page = await contentsClient();
  page.flush();
  page.narrow.matches = true;
  page.emit('media:change');
  page.flush();
  page.window.scrollY = 1076;
  page.search.value = '已有关键词';
  const element = (tag, role) => ({
    isContentEditable: false,
    closest(selector) {
      return selector
        .split(',')
        .map((part) => part.trim())
        .some((part) => part === tag || part === `[role="${role}"]`)
        ? this
        : null;
    },
  });
  const body = element('body');
  const ignored = [
    { key: '?' },
    { ctrlKey: true },
    { altKey: true },
    { metaKey: true },
    { isComposing: true },
    { repeat: true },
    { defaultPrevented: true },
    { target: element('input') },
    { target: element('textarea') },
    { target: element('select') },
    { target: { isContentEditable: true } },
    { target: element('span', 'textbox') },
    { target: element('span', 'searchbox') },
    { target: element('span', 'combobox') },
    { target: page.search },
  ];
  for (const options of ignored) {
    let prevented = false;
    page.emit('keydown', {
      key: '/',
      target: body,
      ...options,
      preventDefault() {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.equal(page.focus.element, undefined);
    assert.equal(page.contents.open, false);
  }
  let prevented = false;
  page.emit('keydown', {
    key: '/',
    target: body,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(page.contents.open, true);
  assert.equal(page.focus.element, page.search);
  assert.equal(page.search.value, '已有关键词');
  assert.equal(page.search.selectionStart, 0);
  assert.equal(page.search.selectionEnd, '已有关键词'.length);
  assert.equal(page.window.scrollY, 1076);
});
