import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  INDEX_PATH, OTA_REPO, WORKER_URL, isChannel, keyFor, parseIndex,
  parseManifest, type ActiveHead, type Channel, type UpdateHead,
} from "../worker/src/model.ts";
import { assertSource, loadBaseline, prepareSource, recordIPA, type Baseline } from "./baseline.ts";
import { buildUpdate, checkSourcePatch } from "./build.ts";
import {
  evidenceDirectory, exportPatch, initializeDevelopment, reportStatus, sourceDirectory, syncSource,
} from "./development.ts";
import {
  archive, assertImmutability, release, type Upload,
} from "./github.ts";
import { assertClean, digest, git, json, root } from "./local.ts";
import { applyPatch, patchPath, readPatch } from "./patch.ts";
import {
  promotedManifest, readArchived, verifyManifestAssets, writeArchivedManifest, writeReceipt, type Receipt,
} from "./releases.ts";
import { indexedPublications, indexRef, indexSnapshot, initializeIndex, pushIndex, requireRefs } from "./store.ts";

const usage = `U4 OTA
  npm run ota -- init [--ipa-tag TAG]
  npm run ota -- status [--ipa-tag TAG] [--channel beta|stable] [--history] [--json]
  npm run ota -- sync --ipa-tag TAG [--destination CHECKOUT]
  npm run ota -- apply-patch --ipa-tag TAG [--source CHECKOUT] [--from GIT_REF]
  npm run ota -- export-patch --ipa-tag TAG [--source CHECKOUT]
  npm run ota -- check --ipa-tag TAG [--source CLEAN_CHECKOUT]
  npm run ota -- record-ipa --ipa-tag TAG --source CHECKOUT --upstream FULL_SHA [--ipa FILE]
  npm run ota -- prepare --ipa-tag TAG --destination NEW_DIR
  npm run ota -- stable-patch
  npm run ota -- build --ipa-tag TAG --channel beta|stable [--source CLEAN_CHECKOUT] [--baseline-smoke]
  npm run ota -- publish --ipa-tag TAG --channel beta|stable [--source CLEAN_CHECKOUT] [--baseline-smoke]
  npm run ota -- promote --ipa-tag TAG --from BETA_OTA_TAG [--source CLEAN_CHECKOUT] [--dry-run]
  npm run ota -- rollback --ipa-tag TAG --channel beta|stable --to OTA_TAG|embedded
  npm run ota -- verify-live --ipa-tag TAG --channel beta|stable [--worker-url URL]
`;

const [action, ...args] = process.argv.slice(2);
const { values } = parseArgs({
  args,
  options: {
    "ipa-tag": { type: "string" },
    "source": { type: "string" },
    "upstream": { type: "string" },
    "ipa": { type: "string" },
    "channel": { type: "string" },
    "destination": { type: "string" },
    "from": { type: "string" },
    "to": { type: "string" },
    "worker-url": { type: "string" },
    "stable-base": { type: "string" },
    "baseline-smoke": { type: "boolean" },
    "history": { type: "boolean" },
    "json": { type: "boolean" },
    "dry-run": { type: "boolean" },
    "help": { type: "boolean" },
  },
});

function required(key: keyof typeof values): string {
  const value = values[key];
  if (typeof value !== "string" || !value) throw new Error(`--${key} is required`);
  return value;
}

function branchFor(channel: Channel): "main" | "beta" {
  return channel === "stable" ? "main" : "beta";
}

function sourceFor(channel: Channel) {
  assertClean(root);
  const branch = branchFor(channel);
  if (git(root, ["branch", "--show-current"]).trim() !== branch) {
    throw new Error(`Use the ${branch} branch to publish or build ${channel}`);
  }
  const previous = git(root, ["rev-parse", `refs/remotes/origin/${branch}`]).trim();
  const commit = git(root, ["rev-parse", "HEAD"]).trim();
  git(root, ["merge-base", "--is-ancestor", previous, commit]);
  return { branch, previous, commit };
}

function nextPublication(baseline: Baseline, channel: Channel, ...previous: (ActiveHead | undefined)[]) {
  const id = randomUUID();
  return {
    id,
    tag: `ota-${channel}-${baseline.ipaTag}-${id.replaceAll("-", "")}`,
    createdAt: new Date(Math.max(
      Date.now(), Date.parse(baseline.embeddedCreatedAt) + 1,
      ...previous.map((head) => head ? Date.parse(head.createdAt) + 1 : 0),
    )).toISOString(),
  };
}

async function activate(
  snapshot: ReturnType<typeof indexSnapshot>,
  receipt: Receipt,
  files: Upload[],
  source?: ReturnType<typeof sourceFor>,
) {
  const { head, baseline, channel } = receipt;
  const expected = { [indexRef]: snapshot.commit,
    ...(source ? { [`refs/heads/${source.branch}`]: source.previous } : {}) };
  await assertImmutability();
  requireRefs(root, expected);
  git(root, ["push", "origin", `${receipt.patchCommit}:refs/tags/${head.tag}`]);
  const archived = await archive(head.tag, receipt.patchCommit, files, channel === "beta",
    `U4 ${channel}  ·  ${baseline.ipaTag}  ·  ${baseline.runtimeVersion}\n\n` +
      `Embedded Update ID ${baseline.embeddedUpdateId}\n\n` +
      (receipt.promotedFrom ? `Promoted beta release \`${receipt.promotedFrom}\`.\n\n` : "") +
      `U4 is an unofficial iOS client based on T3 Code. Compatibility metadata is in ota.json.`);
  const index = structuredClone(snapshot.index);
  index.active[keyFor(baseline, channel)] = head;
  index.stablePatchTag = receipt.stablePatchTag;
  const text = json(index);
  parseIndex(text);
  try {
    const next = pushIndex(root, snapshot.commit, { [INDEX_PATH]: text },
      `release: activate ${head.tag}`, source);
    console.log(`Activated ${archived.html_url} with index commit ${next}`);
  } catch (error) {
    throw new Error(`Verified release ${archived.html_url} remains inactive. ${(error as Error).message}`);
  }
}

async function buildOrPublish(
  snapshot: ReturnType<typeof indexSnapshot>, baseline: Baseline, channel: Channel,
) {
  const source = sourceFor(channel);
  const stableBase = values["stable-base"];
  if (stableBase !== undefined && (channel !== "stable" || stableBase !== snapshot.index.stablePatchTag)) {
    throw new Error("The verified stable patch changed. Re-read it before weekly porting.");
  }
  const patch = readPatch(root, source.commit);
  const next = nextPublication(baseline, channel, snapshot.index.active[keyFor(baseline, channel)]);
  const built = buildUpdate({
    baseline, channel, source: values.source, patch, ...next, baselineSmoke: values["baseline-smoke"] ?? false,
  });
  const head: UpdateHead = {
    kind: "update", ...next, ipaTag: baseline.ipaTag,
    manifestSha256: digest(readFileSync(join(built.directory, "manifest.json"))),
  };
  const receipt: Receipt = {
    schema: 1, channel, baseline, head, patchCommit: source.commit, patchSha256: digest(patch),
    stablePatchTag: channel === "stable" ? head.tag : snapshot.index.stablePatchTag,
  };
  const metadata = writeReceipt(built.directory, receipt);
  if (action === "publish") await activate(snapshot, receipt, [metadata, ...built.files], source);
  else console.log(`Verified export: ${built.directory}`);
}

async function promote(snapshot: ReturnType<typeof indexSnapshot>, baseline: Baseline, target: string) {
  const source = sourceFor("stable");
  const patch = readPatch(root, source.commit);
  const beta = await readArchived(target, baseline, "beta");
  const previous = snapshot.index.active[keyFor(baseline, "stable")];
  const next = nextPublication(baseline, "stable", previous, beta.receipt.head);
  const indexed = indexedPublications(root, snapshot.commit, target).get(target);
  const manifest = promotedManifest(baseline, beta, patch, indexed, next);
  if (previous?.kind === "update" && !values["dry-run"]) {
    const current = await readArchived(previous.tag, baseline, "stable");
    if (current.receipt.promotedFrom === target) {
      console.log(`${target} is already active on stable as ${previous.tag}`);
      return;
    }
  }
  const directory = evidenceDirectory(next.tag);
  checkSourcePatch({ baseline, source: values.source, patch, directory });
  await verifyManifestAssets(manifest);
  const file = writeArchivedManifest(directory, manifest);
  const head: UpdateHead = {
    kind: "update", ...next, ipaTag: baseline.ipaTag, manifestSha256: digest(readFileSync(file.path)),
  };
  const receipt: Receipt = {
    schema: 1, channel: "stable", baseline, head, patchCommit: source.commit,
    patchSha256: beta.receipt.patchSha256, stablePatchTag: next.tag, promotedFrom: target,
  };
  const files = [writeReceipt(directory, receipt), file];
  if (values["dry-run"]) console.log(`Verified promotion of ${target}: ${directory}`);
  else await activate(snapshot, receipt, files, source);
}

async function rollback(
  snapshot: ReturnType<typeof indexSnapshot>, baseline: Baseline, channel: Channel, target: string,
) {
  const previous = snapshot.index.active[keyFor(baseline, channel)];
  if (!previous) throw new Error("There is no active OTA publication for this IPA and channel");
  if (target === previous.tag || (target === "embedded" && previous.kind === "embedded")) {
    throw new Error("That rollback target is already active");
  }
  const next = nextPublication(baseline, channel, previous);
  const directory = evidenceDirectory(next.tag);
  let stablePatchTag = snapshot.index.stablePatchTag;
  let files: Upload[] = [];
  let head: ActiveHead;
  let patchCommit: string;
  let patchSha256: string;
  let promotedFrom: string | undefined;
  if (target === "embedded") {
    head = { kind: "embedded", tag: next.tag, createdAt: next.createdAt, ipaTag: baseline.ipaTag };
    patchCommit = git(root, ["rev-parse", `refs/remotes/origin/${branchFor(channel)}`]).trim();
    patchSha256 = digest("");
    if (stablePatchTag === previous.tag) stablePatchTag = null;
  } else {
    const archived = await readArchived(target, baseline, channel);
    await verifyManifestAssets(archived.manifest);
    patchCommit = archived.receipt.patchCommit;
    patchSha256 = archived.receipt.patchSha256;
    promotedFrom = archived.receipt.promotedFrom;
    const manifest = { ...archived.manifest, id: next.id, createdAt: next.createdAt };
    const file = writeArchivedManifest(directory, manifest);
    head = { kind: "update", ...next, ipaTag: baseline.ipaTag,
      manifestSha256: digest(readFileSync(file.path)) };
    files = [file];
    if (stablePatchTag === previous.tag) stablePatchTag = next.tag;
  }
  const receipt: Receipt = {
    schema: 1, channel, baseline, head, patchCommit, patchSha256, stablePatchTag,
    rollbackOf: target === "embedded" ? previous.tag : target, promotedFrom,
  };
  await activate(snapshot, receipt, [writeReceipt(directory, receipt), ...files]);
}

async function verifyLive(snapshot: ReturnType<typeof indexSnapshot>, baseline: Baseline, channel: Channel) {
  const head = snapshot.index.active[keyFor(baseline, channel)];
  const worker = values["worker-url"] ?? WORKER_URL;
  const request = (overrides: Record<string, string> = {}) => fetch(worker, {
    signal: AbortSignal.timeout(20000),
    headers: {
      Accept: "application/expo+json, multipart/mixed;q=0",
      "Expo-Protocol-Version": "1",
      "Expo-Platform": "ios",
      "Expo-Channel-Name": channel,
      "Expo-Runtime-Version": baseline.runtimeVersion,
      "Expo-Embedded-Update-ID": baseline.embeddedUpdateId,
      ...overrides,
    },
  });
  async function expect204(overrides?: Record<string, string>) {
    const response = await request(overrides);
    if (response.status !== 204 || response.headers.get("Expo-Protocol-Version") !== "1" ||
        response.headers.has("Content-Type") || (await response.text()) !== "") {
      throw new Error(`Expected an Expo 204, got HTTP ${response.status}`);
    }
  }
  await expect204({ "Expo-Runtime-Version": "0".repeat(40) });
  await expect204({ "Expo-Embedded-Update-ID": "00000000-0000-4000-8000-000000000000" });
  await expect204({ "Expo-Channel-Name": "unknown" });
  if (!head) {
    await expect204();
  } else if (head.kind === "embedded") {
    await expect204({ "Expo-Current-Update-ID": baseline.embeddedUpdateId });
    const response = await request({ Accept: "multipart/mixed", "Expo-Current-Update-ID": randomUUID() });
    const text = await response.text();
    if (response.status !== 200 || !text.includes("rollBackToEmbedded") || !text.includes(head.createdAt)) {
      throw new Error("Worker has not exposed the embedded rollback directive");
    }
  } else {
    const response = await request();
    if (response.status !== 200) throw new Error(`Worker has not exposed ${head.tag}: HTTP ${response.status}`);
    const body = await response.text();
    if (digest(body) !== head.manifestSha256) throw new Error("Live manifest does not match the active index");
    const manifest = parseManifest(body, baseline, head, channel);
    await expect204({ "Expo-Current-Update-ID": head.id });
    await verifyManifestAssets(manifest);
    console.log(`Verified ${manifest.assets.length + 1} live assets`);
  }
  console.log(`Verified ${baseline.ipaTag} / ${channel} at ${worker}`);
}

async function main() {
  if (!action || action === "--help" || action === "-h" || values.help) return console.log(usage);
  if (values["dry-run"] && action !== "promote") throw new Error("--dry-run is supported by promote");
  if (values.from !== undefined && action !== "promote" && action !== "apply-patch") {
    throw new Error("--from is supported by promote and apply-patch");
  }
  if (action === "promote" && values.channel !== undefined) {
    throw new Error("promote targets stable and expects a beta release through --from");
  }
  if (action === "init" && !values["ipa-tag"]) return initializeDevelopment();
  if (action === "init-index") {
    console.log(initializeIndex(root));
    return;
  }
  const snapshot = indexSnapshot(root);
  const channel = values.channel;
  if (channel !== undefined && !isChannel(channel)) throw new Error("--channel must be stable or beta");
  if (action === "status") {
    return reportStatus(snapshot, {
      tag: values["ipa-tag"], channel, history: values.history ?? false, json: values.json ?? false,
    });
  }
  if (action === "stable-patch") {
    const tag = snapshot.index.stablePatchTag;
    if (tag) {
      const published = await release(OTA_REPO, tag);
      if (published.draft || !published.immutable) throw new Error("The stable patch tag is not immutable");
    }
    console.log(tag ?? "");
    return;
  }
  if (action === "record-ipa") {
    await recordIPA(snapshot.commit, {
      tag: required("ipa-tag"), source: resolve(required("source")), upstream: required("upstream"),
      ipa: values.ipa ? resolve(values.ipa) : undefined,
    });
    return;
  }
  const baseline = loadBaseline(snapshot.commit, required("ipa-tag"));
  switch (action) {
    case "init":
      return initializeDevelopment(baseline);
    case "prepare":
      return console.log(prepareSource(baseline, required("destination")));
    case "sync":
      return console.log(syncSource(baseline, values.destination));
    case "export-patch":
      return console.log(`Saved ${exportPatch(baseline, values.source)}`);
    case "apply-patch": {
      const source = sourceDirectory(baseline, values.source);
      assertSource(source, baseline);
      const revision = git(root, ["rev-parse", "--verify", "--end-of-options", `${values.from ?? "HEAD"}^{commit}`]).trim();
      const patch = readPatch(root, revision);
      if (!patch) return console.log(`No OTA patch at ${revision} for ${baseline.ipaTag}`);
      applyPatch(source, patch, evidenceDirectory(`patch-${baseline.ipaTag}`));
      return console.log(`Applied ${revision} to ${source}`);
    }
    case "check": {
      const path = join(root, patchPath);
      const directory = evidenceDirectory(`check-${baseline.ipaTag}`);
      checkSourcePatch({ baseline, source: values.source, patch: existsSync(path) ? readFileSync(path, "utf8") : "", directory });
      return console.log(`Fingerprint evidence: ${directory}`);
    }
    case "promote":
      return promote(snapshot, baseline, required("from"));
  }
  if (!isChannel(channel)) throw new Error("--channel must be stable or beta");
  switch (action) {
    case "build":
    case "publish":
      return buildOrPublish(snapshot, baseline, channel);
    case "rollback":
      return rollback(snapshot, baseline, channel, required("to"));
    case "verify-live":
      return verifyLive(snapshot, baseline, channel);
    default:
      throw new Error(`Unknown action ${action}\n${usage}`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
