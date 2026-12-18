import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  INDEX_PATH, OTA_REPO, WORKER_URL, downloadUrl, isChannel, keyFor, otaTag, parseIndex,
  parseManifest, type ActiveHead, type Channel, type Manifest, type UpdateHead,
} from "../worker/src/model.ts";
import { loadBaseline, prepareSource, recordIPA, type Baseline } from "./baseline.ts";
import { buildUpdate, readPatch } from "./build.ts";
import {
  archive, assertImmutability, readPublic, release, verifyDownloads, type Upload,
} from "./github.ts";
import { assertClean, digest, git, json, root, scratch, writeJson } from "./local.ts";
import { indexRef, indexSnapshot, initializeIndex, pushIndex, requireRefs } from "./store.ts";

const usage = `U4 OTA
  npm run ota -- record-ipa --ipa-tag TAG --source CHECKOUT --upstream FULL_SHA [--ipa FILE]
  npm run ota -- prepare --ipa-tag TAG --destination NEW_DIR
  npm run ota -- stable-patch
  npm run ota -- build --ipa-tag TAG --channel beta|stable [--source CLEAN_CHECKOUT] [--baseline-smoke]
  npm run ota -- publish --ipa-tag TAG --channel beta|stable [--source CLEAN_CHECKOUT] [--baseline-smoke]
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
    "to": { type: "string" },
    "worker-url": { type: "string" },
    "stable-base": { type: "string" },
    "baseline-smoke": { type: "boolean" },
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

function nextPublication(baseline: Baseline, channel: Channel, previous?: ActiveHead) {
  const id = randomUUID();
  return {
    id,
    tag: `ota-${channel}-${baseline.ipaTag}-${id.replaceAll("-", "")}`,
    createdAt: new Date(Math.max(
      Date.now(), Date.parse(baseline.embeddedCreatedAt) + 1,
      previous ? Date.parse(previous.createdAt) + 1 : 0,
    )).toISOString(),
  };
}

type Receipt = {
  schema: 1;
  channel: Channel;
  baseline: Baseline;
  patchCommit: string;
  patchSha256: string;
  stablePatchTag: string | null;
  head: ActiveHead;
  rollbackOf?: string;
};

function writeReceipt(directory: string, receipt: Receipt): Upload {
  const path = join(directory, "ota.json");
  writeJson(path, receipt);
  return { name: "ota.json", path, contentType: "application/json" };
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

async function readArchived(tag: string, baseline: Baseline, channel: Channel) {
  if (!otaTag.test(tag) || !tag.startsWith(`ota-${channel}-${baseline.ipaTag}-`)) {
    throw new Error("Select an OTA release in this channel for this exact IPA");
  }
  const published = await release(OTA_REPO, tag);
  if (published.draft || !published.immutable) throw new Error("The rollback target is not immutable");
  const bytes = await readPublic(downloadUrl(tag, "ota.json"), 1024 * 1024);
  const receipt = JSON.parse(bytes.toString("utf8")) as Receipt;
  if (published.assets.find(({ name }) => name === "ota.json")?.digest !== `sha256:${digest(bytes)}` ||
      receipt.schema !== 1 || receipt.head.tag !== tag || receipt.head.kind !== "update" ||
      receipt.channel !== channel || receipt.baseline.ipaSha256 !== baseline.ipaSha256 ||
      keyFor(receipt.baseline, channel) !== keyFor(baseline, channel)) {
    throw new Error("The historical update is incompatible with this IPA");
  }
  const body = await readPublic(downloadUrl(tag, "manifest.json"), 1024 * 1024);
  if (digest(body) !== receipt.head.manifestSha256) throw new Error("Historical manifest SHA-256 mismatch");
  const archivedCommit = git(root, ["rev-parse", `refs/tags/${tag}^{commit}`]).trim();
  if (receipt.patchCommit !== archivedCommit || receipt.patchSha256 !== digest(readPatch(root, archivedCommit))) {
    throw new Error("Historical patch provenance does not match its Git tag");
  }
  const manifest = parseManifest(body.toString("utf8"), baseline, receipt.head, channel);
  await verifyDownloads([manifest.launchAsset, ...manifest.assets].map((asset) => ({
    url: asset.url, hash: Buffer.from(asset.hash, "base64url").toString("hex"),
  })));
  return { receipt, manifest };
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
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, `${next.tag}-`));
  let stablePatchTag = snapshot.index.stablePatchTag;
  let files: Upload[] = [];
  let head: ActiveHead;
  let patchCommit: string;
  let patchSha256: string;
  if (target === "embedded") {
    head = { kind: "embedded", tag: next.tag, createdAt: next.createdAt, ipaTag: baseline.ipaTag };
    patchCommit = git(root, ["rev-parse", `refs/remotes/origin/${branchFor(channel)}`]).trim();
    patchSha256 = digest("");
    if (stablePatchTag === previous.tag) stablePatchTag = null;
  } else {
    const archived = await readArchived(target, baseline, channel);
    patchCommit = archived.receipt.patchCommit;
    patchSha256 = archived.receipt.patchSha256;
    const manifest = { ...archived.manifest, id: next.id, createdAt: next.createdAt };
    const manifestFile = join(directory, "manifest.json");
    writeJson(manifestFile, manifest);
    head = { kind: "update", ...next, ipaTag: baseline.ipaTag,
      manifestSha256: digest(readFileSync(manifestFile)) };
    files = [{ name: "manifest.json", path: manifestFile, contentType: "application/json" }];
    if (stablePatchTag === previous.tag) stablePatchTag = next.tag;
  }
  const receipt: Receipt = {
    schema: 1, channel, baseline, head, patchCommit, patchSha256, stablePatchTag,
    rollbackOf: target === "embedded" ? previous.tag : target,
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
    const manifest: Manifest = parseManifest(body, baseline, head, channel);
    await expect204({ "Expo-Current-Update-ID": head.id });
    await verifyDownloads([manifest.launchAsset, ...manifest.assets].map((asset) => ({
      url: asset.url, hash: Buffer.from(asset.hash, "base64url").toString("hex"),
    })));
    console.log(`Verified ${manifest.assets.length + 1} live assets`);
  }
  console.log(`Verified ${baseline.ipaTag} / ${channel} at ${worker}`);
}

async function main() {
  if (!action || action === "--help" || action === "-h" || values.help) return console.log(usage);
  if (action === "init-index") {
    console.log(initializeIndex(root));
    return;
  }
  const snapshot = indexSnapshot(root);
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
  if (action === "prepare") {
    console.log(prepareSource(baseline, required("destination")));
    return;
  }
  const channel = values.channel;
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
