import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "./build.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const windows = process.platform === "win32";
const os = windows ? "windows" : "linux";
const target = os + "-amd64";
const extension = windows ? ".zip" : ".tar.gz";
const programs = ["remota-server", "remota-agent"].map(
  (name) => name + (windows ? ".exe" : ""),
);
const files = [...programs, "RUNNING.md", "release.json"];
const digest = (data) => createHash("sha256").update(data).digest("hex");
const run = (command, args, cwd) =>
  childProcess.execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
  });
const archiveTool = windows
  ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
  : "tar";
const tar = (args) => run(archiveTool, args);

function releaseName(version) {
  if (version.length > 40 || !/^\d+\.\d+\.\d+-rc\.[1-9]\d*$/.test(version))
    throw new Error("Expected a candidate version such as 0.1.0-rc.1");
  return `remota-${version}-${target}`;
}

function candidateDirectory(version, sourceRoot) {
  const output = resolve(sourceRoot, "dist/releases", releaseName(version));
  if (existsSync(output))
    throw new Error("Candidate already exists; use a new version");
  return output;
}

// Each path is owned by this operation and must remain under its recorded parent.
export function cleanupReleasePaths(failure, paths) {
  const errors = [];
  for (const [path, parent] of paths) {
    if (!path) continue;
    try {
      if (dirname(path) !== parent)
        throw new Error("Unexpected release cleanup path");
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) {
    throw new AggregateError(
      failure ? [failure, ...errors] : errors,
      [
        failure?.message,
        ...errors.map((error) => `Cleanup failed: ${error.message}`),
      ]
        .filter(Boolean)
        .join("\n"),
      { cause: failure ?? errors[0] },
    );
  }
}

export function requireReleaseHost() {
  if ((!windows && process.platform !== "linux") || process.arch !== "x64")
    throw new Error(
      "Release packaging and acceptance require Windows or Linux amd64",
    );
  return os;
}

function checkBinary(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || (!windows && (stat.mode & 0o100) === 0))
    throw new Error("Release binary must be a regular executable file");
  const data = readFileSync(file);
  if (windows) {
    const pe = data.length >= 64 ? data.readUInt32LE(60) : 0;
    if (
      pe < 64 ||
      pe > data.length - 26 ||
      data.readUInt16LE(0) !== 0x5a4d ||
      data.readUInt32LE(pe) !== 0x4550 ||
      data.readUInt16LE(pe + 4) !== 0x8664 ||
      (data.readUInt16LE(pe + 22) & 0x2002) !== 2 ||
      data.readUInt16LE(pe + 24) !== 0x20b
    )
      throw new Error("Release binary must be Windows amd64 PE");
    return;
  }
  if (
    data.length < 64 ||
    data.subarray(0, 7).toString("hex") !== "7f454c46020101" ||
    data.readUInt16LE(18) !== 62
  )
    throw new Error("Release binary must be Linux amd64 ELF");
}

// Package only this fixed file list. Existing candidates are never replaced.
export function packageRelease(version, sourceRoot = root) {
  requireReleaseHost();
  const output = candidateDirectory(version, sourceRoot);
  const name = basename(output);
  const base = dirname(output);
  const binaries = join(sourceRoot, "dist", target);
  for (const file of programs) checkBinary(join(binaries, file));
  const revision = run("git", ["rev-parse", "HEAD"], sourceRoot).trim();
  const dirty = run("git", ["status", "--porcelain"], sourceRoot).trim() !== "";
  mkdirSync(base, { recursive: true });
  const pending = mkdtempSync(join(base, ".candidate-"));
  const temporaryBase = resolve(tmpdir());
  let staging, failure;
  try {
    // WSL checkouts may live on NTFS, where chmod does not preserve POSIX modes.
    staging = mkdtempSync(join(temporaryBase, "remota-release-payload-"));
    const payload = join(staging, name);
    mkdirSync(payload, { mode: 0o755 });
    for (const file of programs)
      copyFileSync(join(binaries, file), join(payload, file));
    copyFileSync(
      join(sourceRoot, "docs/operations.md"),
      join(payload, "RUNNING.md"),
    );
    writeFileSync(
      join(payload, "release.json"),
      JSON.stringify({ version, revision, dirty, target }, null, 2) + "\n",
    );
    if (!windows) {
      chmodSync(payload, 0o755);
      for (const file of files)
        chmodSync(join(payload, file), programs.includes(file) ? 0o755 : 0o644);
    }
    const archive = name + extension;
    const archivePath = join(pending, archive);
    if (windows) tar(["-caf", archivePath, "-C", staging, name]);
    else
      tar([
        "--create",
        "--gzip",
        "--file",
        archivePath,
        "--format=ustar",
        "--sort=name",
        "--mtime=@0",
        "--owner=0",
        "--group=0",
        "--numeric-owner",
        "-C",
        staging,
        name,
      ]);
    writeFileSync(
      join(pending, "SHA256SUMS"),
      `${digest(readFileSync(archivePath))}  ${archive}\n`,
    );
    rmSync(staging, { recursive: true, force: true });
    staging = undefined;
    renameSync(pending, output);
    return output;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    cleanupReleasePaths(failure, [
      [staging, temporaryBase],
      [pending, base],
    ]);
  }
}

function extractArchive(archive, name, output) {
  const archiveArgs = windows ? ["-f", archive] : ["--gzip", "-f", archive];
  const list = (flag) =>
    tar([flag, ...archiveArgs])
      .replace(/\r?\n$/, "")
      .split(/\r?\n/);
  const entries = list("-t");
  const modes = new Map([
    [`${name}/`, "drwxr-xr-x"],
    ...files.map((file) => [
      `${name}/${file}`,
      programs.includes(file) ? "-rwxr-xr-x" : "-rw-r--r--",
    ]),
  ]);
  if (
    JSON.stringify([...entries].sort()) !==
    JSON.stringify([...modes.keys()].sort())
  )
    throw new Error("Unexpected candidate file list");
  const types = list("-tv");
  if (
    types.length !== entries.length ||
    types.some((line, index) => {
      const mode = modes.get(entries[index]);
      return windows ? line[0] !== mode[0] : line.slice(0, 10) !== mode;
    })
  )
    throw new Error("Unexpected candidate file type or permissions");
  tar([
    "-x",
    ...archiveArgs,
    "--directory",
    output,
    "--no-same-owner",
    ...(windows
      ? ["--no-same-permissions", "--no-acls"]
      : ["--same-permissions"]),
  ]);
}

// The output must be a new, owned temporary directory.
export function unpackRelease(directory, output, sourceRoot = root) {
  requireReleaseHost();
  const checksum = readFileSync(join(directory, "SHA256SUMS"), "utf8");
  const match =
    /^([a-f0-9]{64})  (remota-(\d+\.\d+\.\d+-rc\.[1-9]\d*)-[a-z0-9.-]+)\n$/.exec(
      checksum,
    );
  if (!match) throw new Error("Invalid candidate checksum file");
  const [, hash, archiveName, version] = match;
  const name = releaseName(version);
  if (archiveName !== name + extension)
    throw new Error("Invalid candidate checksum file");
  const data = readFileSync(join(directory, archiveName));
  if (digest(data) !== hash) throw new Error("Candidate checksum mismatch");
  if (windows && data.subarray(0, 4).toString("hex") !== "504b0304")
    throw new Error("Candidate archive must be a ZIP");

  // All tar invocations must see the bytes that passed the checksum.
  const archive = join(output, archiveName);
  writeFileSync(archive, data, { flag: "wx" });
  let failure;
  try {
    extractArchive(archive, name, output);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    cleanupReleasePaths(failure, [[archive, output]]);
  }
  const binaries = join(output, name);
  for (const file of programs) checkBinary(join(binaries, file));
  const info = JSON.parse(readFileSync(join(binaries, "release.json"), "utf8"));
  if (
    info.version !== version ||
    info.target !== target ||
    typeof info.dirty !== "boolean" ||
    info.revision !== run("git", ["rev-parse", "HEAD"], sourceRoot).trim()
  )
    throw new Error(
      "Candidate metadata does not match the acceptance checkout",
    );
  if (process.env.CI === "true" && info.dirty)
    throw new Error("CI requires a clean candidate source");
  return binaries;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    requireReleaseHost();
    if (process.argv.length !== 3)
      throw new Error("Usage: node tools/release.mjs <version>");
    candidateDirectory(process.argv[2], root);
    process.env.GOOS = os;
    process.env.GOARCH = "amd64";
    build();
    console.log(`Packaged candidate: ${packageRelease(process.argv[2])}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
