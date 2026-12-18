import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, withTemporaryIndex } from "./local.ts";

export const patchPath = "patches/u4.patch";

export function readPatch(repo: string, commit: string): string {
  return git(repo, ["ls-tree", "--name-only", commit, "--", patchPath]).trim()
    ? git(repo, ["show", `${commit}:${patchPath}`])
    : "";
}

function changedPaths(source: string, env?: NodeJS.ProcessEnv): string[] {
  return git(source, ["diff", ...(env ? ["--cached"] : []), "--no-renames", "--name-only", "-z", "HEAD"], { env })
    .split("\0").filter(Boolean);
}

function requirePatchPaths(files: string[]): void {
  if (!files.length) throw new Error("The patch has no changes relative to the IPA source");
  const allowed = ["apps/mobile/src/", "apps/mobile/assets/", "packages/client-runtime/src/", "packages/shared/src/"];
  const unsafe = files.filter((file) => !allowed.some((directory) => file.startsWith(directory)));
  if (unsafe.length) throw new Error(`OTA patch changes files outside mobile source and client code: ${unsafe.join(", ")}`);
}

export function generatePatch(source: string): string {
  const untracked = git(source, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  const files = [...new Set([...changedPaths(source), ...untracked])];
  requirePatchPaths(files);
  return withTemporaryIndex((env) => {
    git(source, ["read-tree", "HEAD"], { env });
    git(source, ["--literal-pathspecs", "add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      env, input: files.join("\0") + "\0",
    });
    requirePatchPaths(changedPaths(source, env));
    return git(source, ["diff", "--cached", "--binary", "--full-index", "--no-ext-diff", "--no-textconv",
      "--no-renames", "HEAD"], { env });
  });
}

export function applyPatch(source: string, patch: string, directory: string): void {
  const patchFile = join(directory, "u4.patch");
  writeFileSync(patchFile, patch);
  withTemporaryIndex((env) => {
    git(source, ["read-tree", "HEAD"], { env });
    git(source, ["apply", "--cached", patchFile], { env });
    requirePatchPaths(changedPaths(source, env));
  });
  git(source, ["apply", "--index", patchFile]);
}
