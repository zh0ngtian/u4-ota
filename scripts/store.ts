import {
  INDEX_BRANCH, INDEX_PATH, parseIndex, type ActiveHead, type ReleaseIndex,
} from "../worker/src/model.ts";
import { git, json, withTemporaryIndex } from "./local.ts";

export const indexRef = `refs/heads/${INDEX_BRANCH}`;
export const emptyIndex: ReleaseIndex = { schema: 1, stablePatchTag: null, active: {} };

export function indexSnapshot(cwd: string): { commit: string; index: ReleaseIndex } {
  git(cwd, ["fetch", "--prune", "--tags", "origin"]);
  const commit = git(cwd, ["rev-parse", `refs/remotes/origin/${INDEX_BRANCH}`]).trim();
  return { commit, index: parseIndex(git(cwd, ["show", `${commit}:${INDEX_PATH}`])) };
}

export function indexedPublications(cwd: string, commit: string, tag?: string) {
  const history = git(cwd, ["log", "--format=%H", ...(tag ? ["-S", `\"${tag}\"`] : []), commit, "--", INDEX_PATH]);
  const releases = new Map<string, { key: string; head: ActiveHead }>();
  for (const revision of history.trim().split("\n").filter(Boolean)) {
    const index = parseIndex(git(cwd, ["show", `${revision}:${INDEX_PATH}`]));
    for (const [key, head] of Object.entries(index.active)) {
      if ((!tag || head.tag === tag) && !releases.has(head.tag)) releases.set(head.tag, { key, head });
    }
  }
  return releases;
}

export function requireRefs(cwd: string, expected: Record<string, string | null>): void {
  const actual = new Map(git(cwd, ["ls-remote", "origin", ...Object.keys(expected)])
    .trim().split("\n").filter(Boolean).map((line) => {
      const [sha, reference] = line.split("\t");
      return [reference, sha];
    }));
  for (const [reference, commit] of Object.entries(expected)) {
    if ((actual.get(reference) ?? null) !== commit) {
      throw new Error(`Remote ${reference} changed during this run. Fetch the new state and rebuild before activating.`);
    }
  }
}

export function commitFiles(
  cwd: string,
  parent: string | null,
  files: Record<string, string>,
  message: string,
): string {
  return withTemporaryIndex((env) => {
    git(cwd, ["read-tree", ...(parent ? [parent] : ["--empty"])], { env });
    for (const [file, content] of Object.entries(files)) {
      const blob = git(cwd, ["hash-object", "-w", "--stdin"], { input: content }).trim();
      git(cwd, ["update-index", "--add", "--cacheinfo", `100644,${blob},${file}`], { env });
    }
    const tree = git(cwd, ["write-tree"], { env }).trim();
    return git(cwd, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]).trim();
  });
}

export function pushIndex(
  cwd: string,
  previous: string | null,
  files: Record<string, string>,
  message: string,
  source?: { branch: "main" | "beta"; previous: string; commit: string },
): string {
  const sourceRef = source ? `refs/heads/${source.branch}` : undefined;
  requireRefs(cwd, { [indexRef]: previous, ...(source && sourceRef ? { [sourceRef]: source.previous } : {}) });
  const next = commitFiles(cwd, previous, files, message);
  git(cwd, ["push", "--atomic", "origin", `${next}:${indexRef}`,
    ...(source && sourceRef ? [`${source.commit}:${sourceRef}`] : [])]);
  return next;
}

export function initializeIndex(cwd: string): string {
  return pushIndex(cwd, null, { [INDEX_PATH]: json(emptyIndex) }, "chore: initialize OTA release index");
}
