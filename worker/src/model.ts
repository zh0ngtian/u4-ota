export const OTA_REPO = "zh0ngtian/u4-ota";
export const IPA_REPO = "zh0ngtian/t3code";
export const INDEX_BRANCH = "release-index";
export const INDEX_PATH = "releases/index.json";
export const INDEX_URL = `https://raw.githubusercontent.com/${OTA_REPO}/refs/heads/${INDEX_BRANCH}/${INDEX_PATH}`;
export const MANIFEST_PATH = "/v1/manifest";
export const WORKER_URL = `https://u4-ota.305301890.workers.dev${MANIFEST_PATH}`;

export type Channel = "stable" | "beta";
export type BaselineIdentity = { runtimeVersion: string; embeddedUpdateId: string };
export type Asset = {
  key: string;
  hash: string;
  contentType: string;
  fileExtension?: string;
  url: string;
};
export type Manifest = {
  id: string;
  createdAt: string;
  runtimeVersion: string;
  launchAsset: Asset;
  assets: Asset[];
  metadata: Record<string, string>;
  extra: Record<string, unknown>;
};
type Publication = { tag: string; ipaTag: string; createdAt: string };
export type UpdateHead = Publication & { kind: "update"; id: string; manifestSha256: string };
export type EmbeddedHead = Publication & { kind: "embedded" };
export type ActiveHead = UpdateHead | EmbeddedHead;
export type ReleaseIndex = {
  schema: 1;
  stablePatchTag: string | null;
  active: Record<string, ActiveHead>;
};

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const runtime = /^[a-f0-9]{40,64}$/;
export const sha256 = /^[a-f0-9]{64}$/;
export const ipaTag = /^u4-v[0-9]+\.[0-9]+\.[0-9]+(?:-b[0-9]+)?$/;
export const otaTag = /^ota-(?:stable|beta)-u4-v[0-9]+\.[0-9]+\.[0-9]+(?:-b[0-9]+)?-[a-f0-9]{32}$/;
const fileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;
const isoTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const assetHash = /^[a-zA-Z0-9_-]{43}$/;
const mimeType = /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/;

export function isChannel(value: unknown): value is Channel {
  return value === "stable" || value === "beta";
}

export function keyFor(baseline: BaselineIdentity, channel: Channel): string {
  return `ios/${baseline.runtimeVersion}/${baseline.embeddedUpdateId.toLowerCase()}/${channel}`;
}

export function downloadUrl(tag: string, asset: string): string {
  if (!otaTag.test(tag) || !fileName.test(asset)) throw new Error("Invalid release asset name or tag");
  return `https://github.com/${OTA_REPO}/releases/download/${tag}/${asset}`;
}

function isReleaseAsset(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const prefix = `https://github.com/${OTA_REPO}/releases/download/`;
  if (!value.startsWith(prefix)) return false;
  const [tag, file, ...more] = value.slice(prefix.length).split("/");
  return more.length === 0 && otaTag.test(tag) && fileName.test(file);
}

export function validTime(time: unknown): time is string {
  return typeof time === "string" && isoTime.test(time) && Number.isFinite(Date.parse(time));
}

function validHead(head: ActiveHead, channel: Channel): boolean {
  return head != null && typeof head === "object" && otaTag.test(head.tag) &&
    ipaTag.test(head.ipaTag) && head.tag.startsWith(`ota-${channel}-${head.ipaTag}-`) &&
    validTime(head.createdAt) &&
    (head.kind === "embedded" ||
      (head.kind === "update" && uuid.test(head.id) && sha256.test(head.manifestSha256)));
}

export function parseIndex(value: string): ReleaseIndex {
  const index = JSON.parse(value) as ReleaseIndex;
  if (index?.schema !== 1 || !index.active || typeof index.active !== "object" ||
      Array.isArray(index.active) ||
      (index.stablePatchTag !== null &&
        (!otaTag.test(index.stablePatchTag) || !index.stablePatchTag.startsWith("ota-stable-")))) {
    throw new Error("Invalid OTA index");
  }
  for (const [key, head] of Object.entries(index.active)) {
    const [platform, nativeVersion, embeddedId, channel, ...more] = key.split("/");
    if (platform !== "ios" || !runtime.test(nativeVersion) || !uuid.test(embeddedId) ||
        embeddedId !== embeddedId.toLowerCase() || !isChannel(channel) || more.length ||
        !validHead(head, channel)) {
      throw new Error(`Invalid OTA index entry ${key}`);
    }
  }
  return index;
}

function validAsset(asset: Asset): boolean {
  return asset != null && fileName.test(asset.key) && assetHash.test(asset.hash) &&
    mimeType.test(asset.contentType) && isReleaseAsset(asset.url) &&
    (asset.fileExtension === undefined || /^\.[a-zA-Z0-9]{1,16}$/.test(asset.fileExtension));
}

export function parseManifest(
  text: string,
  baseline: BaselineIdentity,
  head: Pick<UpdateHead, "id" | "createdAt" | "ipaTag">,
  channel: Channel,
): Manifest {
  const manifest = JSON.parse(text) as Manifest;
  if (manifest?.id !== head.id || manifest.createdAt !== head.createdAt ||
      manifest.runtimeVersion !== baseline.runtimeVersion || !validAsset(manifest.launchAsset) ||
      !Array.isArray(manifest.assets) || !manifest.assets.every(validAsset) ||
      manifest.metadata?.ipaTag !== head.ipaTag ||
      manifest.metadata?.embeddedUpdateId !== baseline.embeddedUpdateId ||
      manifest.metadata?.channel !== channel || !manifest.extra) {
    throw new Error("Manifest does not match the selected release");
  }
  const keys = [manifest.launchAsset.key, ...manifest.assets.map((asset) => asset.key)];
  if (new Set(keys).size !== keys.length) throw new Error("Manifest contains duplicate asset keys");
  return manifest;
}
