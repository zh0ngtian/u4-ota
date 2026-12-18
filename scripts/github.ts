import { createHash } from "node:crypto";
import { createWriteStream, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { OTA_REPO } from "../worker/src/model.ts";
import { digest, run } from "./local.ts";

export type ReleaseAsset = {
  name: string;
  state: string;
  size: number;
  digest: string | null;
  browser_download_url: string;
};
export type Release = {
  id: number;
  tag_name: string;
  draft: boolean;
  immutable: boolean;
  html_url: string;
  assets: ReleaseAsset[];
};
export type Upload = { name: string; path: string; contentType: string };

let token: string | undefined;

async function github<T>(
  path: string,
  { method = "GET", body, uploadType }: { method?: string; body?: string | Buffer<ArrayBuffer>; uploadType?: string } = {},
): Promise<T> {
  token ??= run("gh", ["auth", "token", "--hostname", "github.com"]).trim();
  const host = uploadType ? "uploads.github.com" : "api.github.com";
  const response = await fetch(`https://${host}/${path}`, {
    method,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(uploadType ? 600000 : 60000),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "U4-OTA",
      ...(body ? { "Content-Type": uploadType ?? "application/json" } : {}),
    },
  });
  if (!response.ok) {
    const retryAfter = response.headers.get("Retry-After");
    throw new Error(`GitHub ${method} ${path} returned ${response.status}${retryAfter ? ` (Retry-After: ${retryAfter}s)` : ""}`);
  }
  return await response.json() as T;
}

export function release(repo: string, tag: string): Promise<Release> {
  return github(`repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
}

async function releaseAssets(id: number): Promise<ReleaseAsset[]> {
  const files: ReleaseAsset[] = [];
  for (let page = 1; ; page++) {
    const batch = await github<ReleaseAsset[]>(`repos/${OTA_REPO}/releases/${id}/assets?per_page=100&page=${page}`);
    files.push(...batch);
    if (batch.length < 100) return files;
  }
}

export async function assertImmutability(): Promise<void> {
  const config = await github<{ enabled: boolean }>(`repos/${OTA_REPO}/immutable-releases`);
  if (!config.enabled) throw new Error("Enable immutable releases on the OTA repository first");
}

export async function readPublic(url: string, maximum: number): Promise<Buffer> {
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!response.ok || !response.body) throw new Error(`Public GET failed with HTTP ${response.status}: ${url}`);
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maximum) throw new Error(`Public asset exceeds expected size: ${url}`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function savePublic(url: string, path: string): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.body) throw new Error(`Public GET failed with HTTP ${response.status}: ${url}`);
  await pipeline(Readable.from(response.body), createWriteStream(path, { flags: "wx" }));
}

export async function verifyPublic(url: string, expected: string, expectedBytes?: number): Promise<void> {
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.body) throw new Error(`Public GET failed with HTTP ${response.status}: ${url}`);
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  if (hash.digest("hex") !== expected || (expectedBytes !== undefined && expectedBytes !== bytes)) {
    throw new Error(`Downloaded asset does not match SHA-256 or size: ${url}`);
  }
}

export async function verifyDownloads(urls: Array<{ url: string; hash: string; bytes?: number }>) {
  for (let start = 0; start < urls.length; start += 6) {
    await Promise.all(urls.slice(start, start + 6).map(({ url, hash, bytes }) => verifyPublic(url, hash, bytes)));
  }
}

export async function archive(
  tag: string,
  commit: string,
  files: Upload[],
  beta: boolean,
  notes: string,
): Promise<Release> {
  const draft = await github<Release>(`repos/${OTA_REPO}/releases`, {
    method: "POST",
    body: JSON.stringify({ tag_name: tag, target_commitish: commit, name: tag, body: notes,
      draft: true, prerelease: beta, make_latest: "false" }),
  });
  console.log(`Draft ${tag} created. Uploading ${files.length} assets.`);
  const uploaded: Array<{ name: string; hash: string; bytes: number }> = [];
  for (const file of files) {
    const body = readFileSync(file.path);
    const hash = digest(body);
    const asset = await github<ReleaseAsset>(
      `repos/${OTA_REPO}/releases/${draft.id}/assets?name=${encodeURIComponent(file.name)}`,
      { method: "POST", body, uploadType: file.contentType },
    );
    if (asset.name !== file.name || asset.state !== "uploaded" || asset.size !== body.length ||
        asset.digest !== `sha256:${hash}`) throw new Error(`Upload verification failed for ${file.name}`);
    uploaded.push({ name: file.name, hash, bytes: body.length });
    if (uploaded.length % 25 === 0) console.log(`Uploaded ${uploaded.length}/${files.length}`);
    // GitHub applies a secondary limit to release mutations. Asset downloads are batched separately.
    await delay(1000);
  }

  const published = await github<Release>(`repos/${OTA_REPO}/releases/${draft.id}`, {
    method: "PATCH",
    body: JSON.stringify({ draft: false, make_latest: "false" }),
  });
  if (published.draft || !published.immutable || published.tag_name !== tag) {
    throw new Error(`Release ${tag} did not become an immutable published release`);
  }
  const publishedAssets = await releaseAssets(published.id);
  const downloads = uploaded.map(({ name, ...expected }) => {
    const asset = publishedAssets.find((item) => item.name === name);
    if (!asset || asset.digest !== `sha256:${expected.hash}`) throw new Error(`Published asset missing: ${name}`);
    return { ...expected, url: asset.browser_download_url };
  });
  await verifyDownloads(downloads);
  console.log(`Verified ${downloads.length} public downloads for ${tag}`);
  return published;
}
