import childProcess from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanupReleasePaths,
  requireReleaseHost,
  unpackRelease,
} from "./release.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const startupTest = "TestBinaryStartup";

export function verifyRelease(
  directory,
  sourceRoot = root,
  { https = false } = {},
) {
  const os = requireReleaseHost();
  const runHTTPS = os === "linux" || https;
  if (runHTTPS && !process.env.REMOTA_HTTPS_CHROMIUM?.trim())
    throw new Error(
      "Set REMOTA_HTTPS_CHROMIUM to a native Chromium executable",
    );
  const base = resolve(tmpdir());
  const temporary = mkdtempSync(join(base, "remota-release-check-"));
  let failure;
  try {
    const binaries = unpackRelease(resolve(directory), temporary, sourceRoot);
    const env = {
      ...process.env,
      GOOS: os,
      GOARCH: "amd64",
      CGO_ENABLED: "0",
      REMOTA_BINARY_DIR: binaries,
      REMOTA_HTTPS_TARGET: os,
    };
    const options = {
      env,
      windowsHide: true,
      // Let Playwright finish its own deadline and Windows CA teardown first.
      timeout: os === "windows" ? 540_000 : 360_000,
    };
    const startup = childProcess.spawnSync(
      "go",
      [
        "test",
        "-json",
        "-mod=readonly",
        "-count=1",
        "-run",
        `^${startupTest}$`,
        "-timeout=45s",
        "./tests/integration",
      ],
      {
        ...options,
        cwd: sourceRoot,
        stdio: ["ignore", "pipe", "inherit"],
        encoding: "utf8",
      },
    );
    if (startup.error) throw startup.error;
    // A skipped or unmatched test also gives go test a zero exit status.
    const events = startup.stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    if (startup.status !== 0) {
      for (const { Output } of events) if (Output) process.stderr.write(Output);
      throw new Error(`Release acceptance failed: go test ${startupTest}`);
    }
    if (
      !events.some(
        ({ Test, Action }) => Test === startupTest && Action === "pass",
      )
    )
      throw new Error(
        `Release acceptance failed: go test ${startupTest} was skipped or missing`,
      );
    if (runHTTPS) {
      const [command, ...args] =
        os === "windows"
          ? ["cmd.exe", "/d", "/s", "/c", "npm.cmd run test:https"]
          : ["npm", "run", "test:https"];
      const browser = childProcess.spawnSync(command, args, {
        ...options,
        cwd: join(sourceRoot, "web"),
        stdio: "inherit",
      });
      if (browser.error) throw browser.error;
      if (browser.status !== 0)
        throw new Error("Release acceptance failed: npm");
    }
    return `PASS extracted ${os}-amd64 candidate: ${runHTTPS ? "startup and HTTPS acceptance" : "startup"}`;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    cleanupReleasePaths(failure, [[temporary, base]]);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const [directory, flag, extra] = process.argv.slice(2);
    if (
      !directory ||
      extra !== undefined ||
      (flag !== undefined && flag !== "--https")
    )
      throw new Error(
        "Usage: node tools/verify-release.mjs <candidate-directory> [--https]",
      );
    console.log(verifyRelease(directory, root, { https: flag === "--https" }));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
