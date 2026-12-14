// @vitest-environment node
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, rmdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { connectHTTPS } from './https';

const children: ChildProcessWithoutNullStreams[] = [];
const bootstrap = `console.log(JSON.stringify({origin:'https://example.invalid',password:'${'p'.repeat(43)}',cdp:'http://127.0.0.1:1',untrustedOrigin:'https://example.invalid',os:'linux'}));`;
const limits = { replyMS: 2_000, graceMS: 100, killMS: 100 };
function launch(script: string) {
  const child = spawn(process.execPath, ['-e', script], { windowsHide: true });
  children.push(child);
  return child;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGKILL');
      await closed;
    }
  }
  children.length = 0;
});

it('启动断言失败保留阶段和诊断，报告中的测试秘密被脱敏', async () => {
  const secret = 'x'.repeat(43);
  const child = launch(`
    console.log(JSON.stringify({failure:'startup'}));
    console.log('https_test.go:88: product startup failed ${secret}');
    process.exitCode = 1;
  `);
  const error = await connectHTTPS(child, limits).catch((error: Error) => error);
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain('startup');
  expect(message).toContain('https_test.go:88: product startup failed');
  expect(message).toContain('[redacted]');
  expect(message.includes(secret)).toBe(false);
});

it('启动程序不存在时报告 ENOENT，清理不等待退出事件', async () => {
  const child = spawn('remota-nonexistent-https-test-helper', [], {
    env: { PATH: '' },
    windowsHide: true,
  });
  children.push(child);
  await expect(connectHTTPS(child, limits)).rejects.toThrow(/startup.*ENOENT/s);
});

it('拒绝无效的临时 CA，应答失败后清理控制器', async () => {
  const child = launch("console.log(JSON.stringify({ca:'invalid'})); process.stdin.resume();");
  const certutil = vi.fn(async () => {});
  await expect(connectHTTPS(child, { ...limits, certutil })).rejects.toThrow(
    'startup: invalid temporary Windows test CA',
  );
  expect(certutil).not.toHaveBeenCalled();
  expect(child.exitCode).toBe(0);
});

it('启动与删除测试 CA 同时失败时报告两处错误并保留公开证书', async () => {
  const pem = `-----BEGIN CERTIFICATE-----
MIIBSTCB8aADAgECAghYk/gOlHU5KjAKBggqhkjOPQQDAjAZMRcwFQYDVQQDEw5S
ZW1vdGEgdGVzdCBDQTAeFw0yNjExMTkwMDAwMDBaFw0yNjExMTkwMTAwMDBaMBkx
FzAVBgNVBAMTDlJlbW90YSB0ZXN0IENBMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcD
QgAETofxuBWnyKA3LPMeg7gkzYDcwNxWXcC/GKT8k1zxbRolgu/TNSw2nkJhLRmp
bmdbunIAqcGQewi887zJQyvevqMjMCEwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8B
Af8EBAMCAgQwCgYIKoZIzj0EAwIDRwAwRAIgL73FDzFpN23FyOeJ7dUm4td3IU4Q
vvhjcrC22PcLW5oCIEDBb86s7eFU4SUg1nAMGdWHK8idMd40TFIJqPAXBObU
-----END CERTIFICATE-----`;
  const ca = new X509Certificate(pem);
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(ca.validTo) - 30 * 60_000);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let certificate: string | undefined;
  const certutil = vi.fn(async (args: string[], _timeout: number) => {
    if (args[1] === '-addstore') {
      certificate = args[3];
      return;
    }
    throw new Error('simulated certificate removal failure');
  });
  const child = launch(`
    console.log(JSON.stringify({ca: ${JSON.stringify(pem)}}));
    process.stdin.once('data', () => {
      console.error('simulated browser startup failure');
      console.log(JSON.stringify({failure:'startup'}));
      process.exitCode = 1;
      process.stdin.destroy();
    });
  `);
  try {
    const error = await connectHTTPS(child, { ...limits, certutil }).catch((error: Error) => error);
    expect(error).toBeInstanceOf(AggregateError);
    if (!(error instanceof Error) || !certificate)
      throw new Error('setup did not install the test CA');
    const fingerprint = ca.fingerprint.replaceAll(':', '');
    expect(certutil).toHaveBeenNthCalledWith(
      1,
      ['-user', '-addstore', 'Root', certificate],
      45_000,
    );
    expect(certutil).toHaveBeenNthCalledWith(
      2,
      ['-user', '-delstore', 'Root', fingerprint],
      120_000,
    );
    for (const detail of [
      'simulated browser startup failure',
      'simulated certificate removal failure',
      fingerprint,
      certificate,
    ]) {
      expect(error.message).toContain(detail);
    }
    expect(await readFile(certificate)).toEqual(ca.raw);
  } finally {
    if (certificate) {
      await rm(certificate, { force: true });
      await rmdir(dirname(certificate));
    }
  }
});

it('命令期间控制器退出时报告当前操作和 stderr 原因', async () => {
  const products = await connectHTTPS(
    launch(`${bootstrap}
      process.stdin.once('data', () => {
        console.error('http_test.go:88: POST /mcp: HTTP 403, want 200');
        process.exitCode = 1;
        process.stdin.destroy();
      });
    `),
    limits,
  );
  await expect(products.call({ action: 'tool' })).rejects.toThrow(/tool.*HTTP 403/s);
  await expect(products.stop()).rejects.toThrow('shutdown');
});

it.each([false, true])(
  '退出超时尝试强制回收，kill 无效=%s 时仍在最终截止返回',
  async (killFails) => {
    const child = launch(`${bootstrap}
    process.stdin.resume();
    process.stdin.on('end', () => {});
    setInterval(() => {}, 1000);
  `);
    const products = await connectHTTPS(child, limits);
    const kill = vi.spyOn(child, 'kill');
    if (killFails) kill.mockReturnValue(false);
    await expect(products.stop()).rejects.toThrow(
      killFails ? 'shutdown: timed out' : 'shutdown: required forced cleanup',
    );
    expect(kill).toHaveBeenCalledWith('SIGKILL');
    if (!killFails) expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  },
);
