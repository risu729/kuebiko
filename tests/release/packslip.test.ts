import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { appendFile, copyFile, cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const VERSION = "1.2.3";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const LINUX_ARCHIVE = `kuebiko-v${VERSION}-linux-x64.tar.gz`;
const MACOS_ARCHIVE = `kuebiko-v${VERSION}-macos-arm64.tar.gz`;
const WINDOWS_ARCHIVE = `kuebiko-v${VERSION}-windows-x64.zip`;
const TASKS = path.join(import.meta.dir, "../../mise-tasks");

type Result = {
  exitCode: number;
  output: string;
};

let root = "";
let releaseDirectory = "";

const run = async (command: string[], cwd = root, env = {}): Promise<Result> => {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...env },
    stderr: "pipe",
    stdout: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    child.stdout.text(),
    child.stderr.text(),
    child.exited,
  ]);
  return { exitCode, output: `${stdout}${stderr}` };
};

const runOk = async (command: string[], cwd?: string, env?: object): Promise<void> => {
  const { exitCode, output } = await run(command, cwd, env);
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} exited with ${exitCode}: ${output}`);
  }
};

// Signs like the release workflow, but with a local key instead of its OIDC identity.
const sign = async (
  directory: string,
  options: { archives?: string[]; project?: string; version?: string } = {},
): Promise<Result> => {
  const {
    archives = [LINUX_ARCHIVE, MACOS_ARCHIVE, WINDOWS_ARCHIVE],
    project = "github.com/risu729/kuebiko",
    version = VERSION,
  } = options;
  const manifest = path.join(directory, "packslip.toml");
  await runOk([path.join(TASKS, "describe-release")], root, {
    usage_directory: directory,
    usage_output: manifest,
    usage_version: VERSION,
  });
  const repository = "https://github.com/risu729/kuebiko";
  const flags = {
    "--commit": COMMIT,
    "--key": path.join(root, "test.key"),
    "--manifest": manifest,
    "--out": directory,
    "--project": project,
    "--source-repo": repository,
    "--tag": `v${VERSION}`,
    "--url-base": `${repository}/releases/download/v${VERSION}`,
    "--version": version,
  };
  return run([
    "packslip",
    "create",
    "--no-log",
    ...Object.entries(flags).flat(),
    "--",
    ...archives.map((archive) => path.join(directory, archive)),
  ]);
};

const verify = (directory: string, env: Record<string, string> = {}): Promise<Result> =>
  run([path.join(TASKS, "verify-release")], root, {
    usage_commit: COMMIT,
    usage_directory: directory,
    usage_public_key: path.join(root, "test.pub"),
    usage_version: VERSION,
    ...env,
  });

const copyRelease = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(root, "release-"));
  await cp(releaseDirectory, directory, { recursive: true });
  return directory;
};

// The release tasks are Bash scripts that run on Linux only.
describe.skipIf(process.platform === "win32")("release packslip", () => {
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "kuebiko-release-"));
    releaseDirectory = path.join(root, "release");
    await mkdir(releaseDirectory);
    await Bun.write(path.join(root, "kuebiko"), "#!/bin/sh\n");
    await Bun.write(path.join(root, "kuebiko.exe"), "MZ");
    await runOk(["tar", "-czf", path.join(releaseDirectory, LINUX_ARCHIVE), "kuebiko"]);
    await copyFile(
      path.join(releaseDirectory, LINUX_ARCHIVE),
      path.join(releaseDirectory, MACOS_ARCHIVE),
    );
    await runOk(["zip", "-q", path.join(releaseDirectory, WINDOWS_ARCHIVE), "kuebiko.exe"]);
    await runOk(["packslip", "keygen", "--out", "test.key"]);
    const { exitCode, output } = await sign(releaseDirectory);
    expect(output).toContain("signed by");
    expect(exitCode).toBe(0);
  });

  afterAll(async () => {
    await rm(root, { force: true, recursive: true });
  });

  it("accepts the three signed archives", async () => {
    const { exitCode, output } = await verify(releaseDirectory);
    expect(output).toContain("glibc>=2.17");
    expect(output).toContain("os>=13.0");
    expect(output).toContain("os>=10.0.17763");
    expect(exitCode).toBe(0);
  });

  it("rejects a bundle that the release workflow did not sign", async () => {
    const { exitCode, output } = await verify(releaseDirectory, { usage_public_key: "" });
    expect(output).toContain("verification failed");
    expect(exitCode).not.toBe(0);
  });

  it("rejects a bundle signed with another key", async () => {
    await runOk(["packslip", "keygen", "--out", "other.key"]);
    const { exitCode, output } = await verify(releaseDirectory, {
      usage_public_key: path.join(root, "other.pub"),
    });
    expect(output).toContain("verification failed");
    expect(exitCode).not.toBe(0);
  });

  it("rejects an archive changed after signing", async () => {
    const directory = await copyRelease();
    await appendFile(path.join(directory, WINDOWS_ARCHIVE), "changed");
    const { exitCode, output } = await verify(directory);
    expect(output).toContain(WINDOWS_ARCHIVE);
    expect(exitCode).not.toBe(0);
  });

  it.each([
    ["project", { project: "github.com/risu729/other" }],
    ["version", { version: "1.2.4" }],
  ])("rejects a release signed for another %s", async (field, options) => {
    const directory = await copyRelease();
    expect(await sign(directory, options)).toHaveProperty("exitCode", 0);
    const { exitCode, output } = await verify(directory);
    expect(output).toContain(`>   "${field}"`);
    expect(exitCode).toBe(1);
  });

  it("rejects a release signed for another commit", async () => {
    const { exitCode, output } = await verify(releaseDirectory, { usage_commit: "f".repeat(40) });
    expect(output).toContain(`"commit": "${COMMIT}"`);
    expect(exitCode).toBe(1);
  });

  it("rejects a platform that Kuebiko does not build for", async () => {
    const directory = await copyRelease();
    const archive = `kuebiko-v${VERSION}-linux-arm64.tar.gz`;
    await copyFile(path.join(directory, LINUX_ARCHIVE), path.join(directory, archive));
    const archives = [LINUX_ARCHIVE, archive, MACOS_ARCHIVE, WINDOWS_ARCHIVE];
    expect(await sign(directory, { archives })).toHaveProperty("exitCode", 0);
    const { exitCode, output } = await verify(directory);
    expect(output).toContain(archive);
    expect(exitCode).toBe(1);
  });

  it("refuses to sign an archive without the executable", async () => {
    const directory = await copyRelease();
    await runOk(["tar", "-czf", path.join(directory, LINUX_ARCHIVE), "kuebiko.exe"]);
    const { exitCode, output } = await sign(directory);
    expect(output).toContain(LINUX_ARCHIVE);
    expect(exitCode).not.toBe(0);
  });
});
