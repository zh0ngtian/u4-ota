import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const scratch = join(root, ".work");
export const gitSha = /^[a-f0-9]{40}$/;

export function run(executable: string, args: string[], options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  inherit?: boolean;
} = {}): string {
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: options.inherit ? "inherit" : "pipe",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const operation = [executable, ...args.slice(0, 3)].join(" ");
    throw new Error(`${operation} exited ${result.status ?? result.signal}\n${result.stderr?.trim().slice(-3500) ?? ""}`);
  }
  return result.stdout ?? "";
}

export function git(cwd: string, args: string[], options: { input?: string; env?: NodeJS.ProcessEnv } = {}) {
  return run("git", args, { cwd, ...options });
}

export function withTemporaryIndex<T>(action: (env: NodeJS.ProcessEnv) => T): T {
  const temporary = mkdtempSync(join(tmpdir(), "u4-git-index-"));
  try {
    return action({ ...process.env, GIT_INDEX_FILE: join(temporary, "index") });
  } finally {
    rmSync(temporary, { recursive: true });
  }
}

export function assertClean(cwd: string): void {
  const status = git(cwd, ["status", "--porcelain"]);
  if (status) throw new Error(`Expected a clean checkout at ${cwd}\n${status}`);
}

export function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

export function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, json(value));
}

export function digest(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}
