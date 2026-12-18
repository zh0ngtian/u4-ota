import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { OTA_REPO, keyFor, type Channel } from "../worker/src/model.ts";
import {
  assertSource, assertSourceRevision, assertToolchain, baselineTags, installDependencies, loadBaseline,
  prepareSource, type Baseline,
} from "./baseline.ts";
import { git, json, root, run, scratch } from "./local.ts";
import { generatePatch, patchPath } from "./patch.ts";
import { indexedPublications, type indexSnapshot } from "./store.ts";

export function initializeDevelopment(baseline?: Baseline): void {
  if (baseline) assertToolchain(root, baseline);
  run("gh", ["auth", "status", "--active", "--hostname", "github.com"], { cwd: root, inherit: true });
  run("npm", ["ci"], { cwd: root, inherit: true });
  const helper = "credential.https://github.com.helper";
  const settings = git(root, ["config", "--local", "--null", "--list"]).split("\0");
  if (!settings.some((setting) => setting.startsWith(`${helper}\n`))) {
    git(root, ["config", "--local", "--add", helper, ""]);
    git(root, ["config", "--local", "--add", helper, "!gh auth git-credential"]);
  }
  console.log(`Development environment ready for ${OTA_REPO}${baseline ? ` and ${baseline.ipaTag}` : ""}`);
}

export function sourceDirectory(baseline: Baseline, directory?: string): string {
  return resolve(directory ?? join(scratch, "sources", baseline.ipaTag));
}

export function syncSource(baseline: Baseline, directory?: string): string {
  const source = sourceDirectory(baseline, directory);
  if (!existsSync(source)) return prepareSource(baseline, source);
  assertSource(source, baseline);
  installDependencies(source, baseline);
  return source;
}

export function exportPatch(baseline: Baseline, directory?: string): string {
  const source = sourceDirectory(baseline, directory);
  assertSourceRevision(source, baseline);
  const patch = generatePatch(source);
  const destination = join(root, patchPath);
  const temporary = mkdtempSync(join(dirname(destination), ".export-"));
  try {
    const file = join(temporary, "u4.patch");
    writeFileSync(file, patch);
    renameSync(file, destination);
  } finally {
    rmSync(temporary, { recursive: true });
  }
  return destination;
}

export function evidenceDirectory(prefix: string): string {
  mkdirSync(scratch, { recursive: true });
  return mkdtempSync(join(scratch, `${prefix}-`));
}

export function reportStatus(
  snapshot: ReturnType<typeof indexSnapshot>, options: {
    tag?: string; channel?: Channel; history: boolean; json: boolean;
  },
) {
  const tags = options.tag ? [options.tag] : baselineTags(snapshot.commit);
  const channels: Channel[] = options.channel ? [options.channel] : ["stable", "beta"];
  const history = options.history ? indexedPublications(root, snapshot.commit) : undefined;
  const baselines = tags.map((tag) => {
    const baseline = loadBaseline(snapshot.commit, tag);
    return {
      ipaTag: tag, appVersion: baseline.appVersion, buildNumber: baseline.buildNumber,
      sourceCommit: baseline.sourceCommit, runtimeVersion: baseline.runtimeVersion,
      embeddedUpdateId: baseline.embeddedUpdateId, node: baseline.pins.node, pnpm: baseline.pins.pnpm,
      channels: channels.map((channel) => {
        const key = keyFor(baseline, channel);
        const active = snapshot.index.active[key] ?? null;
        return {
          channel, active,
          ...(history && { history: [...history.values()]
            .filter((entry) => entry.key === key && entry.head.tag !== active?.tag).map((entry) => entry.head) }),
        };
      }),
    };
  });
  if (options.json) {
    process.stdout.write(json({ indexCommit: snapshot.commit, stablePatchTag: snapshot.index.stablePatchTag, baselines }));
    return;
  }
  console.log(`Index ${snapshot.commit}\nWeekly stable patch ${snapshot.index.stablePatchTag ?? "none"}`);
  for (const baseline of baselines) {
    console.log(`\n${baseline.ipaTag} (${baseline.appVersion}, build ${baseline.buildNumber})`);
    console.log(`  Source ${baseline.sourceCommit}\n  Runtime ${baseline.runtimeVersion}`);
    console.log(`  Embedded ${baseline.embeddedUpdateId}\n  Node ${baseline.node}, pnpm ${baseline.pnpm}`);
    for (const { channel, active, history } of baseline.channels) {
      const selected = active?.kind === "embedded" ? `embedded rollback ${active.tag}` : active?.tag ?? "no OTA";
      console.log(`  ${channel}  ${selected}`);
      for (const previous of history ?? []) console.log(`    history  ${previous.tag} (${previous.kind})`);
    }
  }
}
