import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import {
  mkdtemp,
  readFile,
  rename,
  rm,
  rmdir,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPreviewServer } from './serve_openapi.mjs';

export function encodeDocumentationUrls(document) {
  const result = structuredClone(document);
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.externalDocs?.url === 'string') {
      value.externalDocs.url = value.externalDocs.url.replace(
        /[^\x00-\x7f]+/gu,
        encodeURIComponent,
      );
    }
    Object.values(value).forEach(visit);
  }
  visit(result);
  return result;
}

export async function createPreviewDocument(
  root,
  bundle,
  { onError = console.error } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), 'remota-openapi-preview-'));
  const bundleFile = join(directory, 'bundle.json');
  const file = join(directory, 'openapi.json');
  const stagingFile = join(directory, 'openapi.next.json');
  const watchers = [];
  let closed = false;
  let timer;
  let updates = Promise.resolve();
  let previous = '';

  async function prepare() {
    await bundle(bundleFile);
    if (closed) return;
    const document = JSON.parse(await readFile(bundleFile, 'utf8'));
    const content =
      JSON.stringify(encodeDocumentationUrls(document), null, 2) + '\n';
    if (content === previous) return;
    await writeFile(stagingFile, content, 'utf8');
    await rename(stagingFile, file);
    previous = content;
  }

  function scheduleUpdate() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      updates = updates.then(async () => {
        if (closed) return;
        try {
          await prepare();
        } catch (error) {
          onError(error.message);
        }
      });
    }, 150);
  }

  async function close() {
    closed = true;
    clearTimeout(timer);
    watchers.forEach((watcher) => watcher.close());
    await updates.catch(() => {});
    await Promise.all(
      [bundleFile, file, stagingFile].map((path) => rm(path, { force: true })),
    );
    await rmdir(directory);
  }

  try {
    updates = prepare();
    watchers.push(
      watch(join(root, 'api'), { recursive: true }, (_event, filename) => {
        if (filename?.endsWith('.yaml')) scheduleUpdate();
      }),
      watch(join(root, 'docs/contracts/schemas'), (_event, filename) => {
        if (filename === 'messages.schema.json') scheduleUpdate();
      }),
    );
    await updates;
    return { file, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function openBrowser(url) {
  const command =
    process.platform === 'win32'
      ? 'powershell.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
  const args =
    process.platform === 'win32'
      ? [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Start-Process -FilePath $env:REMOTA_OPENAPI_URL -ErrorAction Stop',
        ]
      : [url];
  const opener = spawn(command, args, {
    env: { ...process.env, REMOTA_OPENAPI_URL: url },
    stdio: 'ignore',
    windowsHide: true,
  });
  const reportFailure = () =>
    console.warn(`Could not open the browser. Open ${url} manually.`);
  opener.once('error', reportFailure);
  opener.once('exit', (code) => {
    if (code === 0) console.log(`Opened OpenAPI preview: ${url}`);
    else reportFailure();
  });
  opener.unref();
}

async function main() {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Start the preview with npm run docs:openapi.');

  const root = fileURLToPath(new URL('../', import.meta.url));
  const args = process.argv.slice(2);
  let port = 8080;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--port' || args[index] === '-p') {
      port = Number(args[index + 1]);
      args.splice(index--, 2);
    } else if (args[index].startsWith('--port=')) {
      port = Number(args[index].slice('--port='.length));
      args.splice(index--, 1);
    }
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error('Invalid preview port.');
  const children = new Set();
  let stopping = false;
  let preview;
  let previewServer;

  function startScalar(arguments_, stdio) {
    const child = spawn(
      process.execPath,
      [
        npmCli,
        'exec',
        '--yes',
        '--',
        '@scalar/cli@latest',
        'document',
        ...arguments_,
      ],
      { cwd: root, stdio, windowsHide: true },
    );
    children.add(child);
    child.once('close', () => children.delete(child));
    return child;
  }

  function completed(child, failureMessage) {
    return new Promise((done, fail) => {
      child.once('error', fail);
      child.once('close', (code) => {
        if (code === 0 || stopping) done();
        else fail(new Error(failureMessage()));
      });
    });
  }

  const signalHandlers = new Map();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      stopping = true;
      process.exitCode = signal === 'SIGINT' ? 130 : 143;
      for (const child of children) child.kill(signal);
    };
    signalHandlers.set(signal, handler);
    process.once(signal, handler);
  }

  try {
    preview = await createPreviewDocument(root, async (bundleFile) => {
      const compiler = startScalar(
        ['bundle', 'api/openapi.yaml', '--output', bundleFile, '--no-input'],
        ['ignore', 'pipe', 'pipe'],
      );
      let output = '';
      for (const stream of [compiler.stdout, compiler.stderr]) {
        stream.on('data', (chunk) => {
          output = (output + chunk.toString()).slice(-4096);
        });
      }
      await completed(
        compiler,
        () => `Could not prepare the OpenAPI preview:\n${output}`,
      );
    });
    if (stopping) return;

    const server = startScalar(
      ['serve', preview.file, '--watch', '--port', '0', ...args],
      ['inherit', 'pipe', 'inherit'],
    );
    const serving = completed(
      server,
      () => 'The OpenAPI preview server stopped with an error.',
    );
    const scalarUrl = await new Promise((done, fail) => {
      let startupOutput = '';
      server.stdout.on('data', (chunk) => {
        process.stdout.write(chunk);
        startupOutput = (startupOutput + chunk.toString()).slice(-4096);
        const plainOutput = startupOutput.replace(
          /\u001b\[[0-?]*[ -/]*[@-~]/g,
          '',
        );
        const ready = plainOutput.match(
          /API Reference server\s+listening on\s+(http:\/\/localhost:\d+)/,
        );
        if (ready) done(ready[1]);
      });
      serving.then(() => done(), fail);
    });
    if (stopping || !scalarUrl) return;
    previewServer = await createPreviewServer(root, scalarUrl, port);
    console.log(`OpenAPI and Markdown preview: ${previewServer.url}`);
    if (!args.includes('--no-input')) openBrowser(previewServer.url);
    await serving;
  } finally {
    stopping = true;
    await previewServer?.close();
    const active = [...children];
    const closed = active.map(
      (child) => new Promise((done) => child.once('close', done)),
    );
    active.forEach((child) => child.kill());
    await Promise.all(closed);
    for (const [signal, handler] of signalHandlers)
      process.off(signal, handler);
    await preview?.close();
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode ||= 1;
  });
}
