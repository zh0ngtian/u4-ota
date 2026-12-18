import { join } from "node:path";
import {
  OTA_REPO, downloadUrl, keyFor, otaTag, parseManifest, type ActiveHead, type Channel, type Manifest, type UpdateHead,
} from "../worker/src/model.ts";
import type { Baseline } from "./baseline.ts";
import { readPublic, release, verifyDownloads, type Upload } from "./github.ts";
import { digest, git, json, root, writeJson } from "./local.ts";
import { readPatch } from "./patch.ts";

export type Receipt = {
  schema: 1;
  channel: Channel;
  baseline: Baseline;
  patchCommit: string;
  patchSha256: string;
  stablePatchTag: string | null;
  head: ActiveHead;
  rollbackOf?: string;
  promotedFrom?: string;
};

export function writeReceipt(directory: string, receipt: Receipt): Upload {
  const path = join(directory, "ota.json");
  writeJson(path, receipt);
  return { name: "ota.json", path, contentType: "application/json" };
}

export function writeArchivedManifest(directory: string, manifest: Manifest): Upload {
  const path = join(directory, "manifest.json");
  writeJson(path, manifest);
  return { name: "manifest.json", path, contentType: "application/json" };
}

type ArchivedUpdate = { receipt: Receipt & { head: UpdateHead }; manifest: Manifest };

export async function readArchived(tag: string, baseline: Baseline, channel: Channel): Promise<ArchivedUpdate> {
  if (!otaTag.test(tag) || !tag.startsWith(`ota-${channel}-${baseline.ipaTag}-`)) {
    throw new Error("Select an OTA release in this channel for this exact IPA");
  }
  const published = await release(OTA_REPO, tag);
  if (published.draft || !published.immutable || published.tag_name !== tag) {
    throw new Error("The OTA release must be a published immutable archive");
  }
  const bytes = await readPublic(downloadUrl(tag, "ota.json"), 1024 * 1024);
  const receipt = JSON.parse(bytes.toString("utf8")) as Receipt & { head: UpdateHead };
  if (published.assets.find(({ name }) => name === "ota.json")?.digest !== `sha256:${digest(bytes)}` ||
      receipt?.schema !== 1 || receipt.head?.tag !== tag || receipt.head.kind !== "update" ||
      receipt.channel !== channel || receipt.baseline?.ipaSha256 !== baseline.ipaSha256 ||
      keyFor(receipt.baseline, channel) !== keyFor(baseline, channel) ||
      receipt.baseline.sourceCommit !== baseline.sourceCommit || receipt.baseline.lockSha256 !== baseline.lockSha256 ||
      json(receipt.baseline.config) !== json(baseline.config) || json(receipt.baseline.pins) !== json(baseline.pins)) {
    throw new Error("The archived update does not match the target IPA baseline");
  }
  const body = await readPublic(downloadUrl(tag, "manifest.json"), 1024 * 1024);
  if (digest(body) !== receipt.head.manifestSha256 ||
      published.assets.find(({ name }) => name === "manifest.json")?.digest !== `sha256:${receipt.head.manifestSha256}`) {
    throw new Error("Archived manifest SHA-256 mismatch");
  }
  const archivedCommit = git(root, ["rev-parse", `refs/tags/${tag}^{commit}`]).trim();
  if (receipt.patchCommit !== archivedCommit || receipt.patchSha256 !== digest(readPatch(root, archivedCommit))) {
    throw new Error("Archived patch provenance does not match its Git tag");
  }
  return { receipt, manifest: parseManifest(body.toString("utf8"), baseline, receipt.head, channel) };
}

export async function verifyManifestAssets(manifest: Manifest): Promise<void> {
  await verifyDownloads([manifest.launchAsset, ...manifest.assets].map((asset) => ({
    url: asset.url, hash: Buffer.from(asset.hash, "base64url").toString("hex"),
  })));
}

export function promotedManifest(
  baseline: Baseline, beta: ArchivedUpdate, patch: string,
  indexed: { key: string; head: ActiveHead } | undefined, next: { id: string; createdAt: string },
): Manifest {
  const { receipt, manifest } = beta;
  if (!indexed || indexed.key !== keyFor(baseline, "beta") || indexed.head.kind !== "update" ||
      indexed.head.tag !== receipt.head.tag || indexed.head.id !== receipt.head.id ||
      indexed.head.createdAt !== receipt.head.createdAt || indexed.head.manifestSha256 !== receipt.head.manifestSha256) {
    throw new Error("The beta archive was never activated for this IPA in the release index");
  }
  if (receipt.patchSha256 === digest("")) throw new Error("A baseline-smoke beta cannot be promoted to stable");
  if (!patch || digest(patch) !== receipt.patchSha256) {
    throw new Error("The approved patch on main must match the patch used to build this beta");
  }
  if (Buffer.from(manifest.launchAsset.hash, "base64url").toString("hex") === baseline.embeddedLaunchSha256) {
    throw new Error("The beta bundle is identical to the embedded IPA bundle");
  }
  const promoted = { ...manifest, id: next.id, createdAt: next.createdAt, metadata: { ...manifest.metadata, channel: "stable" } };
  return parseManifest(json(promoted), baseline, { ...next, ipaTag: baseline.ipaTag }, "stable");
}
