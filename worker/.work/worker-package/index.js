var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/model.ts
var OTA_REPO = "zh0ngtian/u4-ota";
var INDEX_BRANCH = "release-index";
var INDEX_PATH = "releases/index.json";
var INDEX_URL = `https://raw.githubusercontent.com/${OTA_REPO}/refs/heads/${INDEX_BRANCH}/${INDEX_PATH}`;
var MANIFEST_PATH = "/v1/manifest";
var WORKER_URL = `https://u4-ota.305301890.workers.dev${MANIFEST_PATH}`;
var uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
var runtime = /^[a-f0-9]{40,64}$/;
var sha256 = /^[a-f0-9]{64}$/;
var ipaTag = /^u4-v[0-9]+\.[0-9]+\.[0-9]+(?:-b[0-9]+)?$/;
var otaTag = /^ota-(?:stable|beta)-u4-v[0-9]+\.[0-9]+\.[0-9]+(?:-b[0-9]+)?-[a-f0-9]{32}$/;
var fileName = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}$/;
var isoTime = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
var assetHash = /^[a-zA-Z0-9_-]{43}$/;
var mimeType = /^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/;
function isChannel(value) {
  return value === "stable" || value === "beta";
}
__name(isChannel, "isChannel");
function keyFor(baseline, channel) {
  return `ios/${baseline.runtimeVersion}/${baseline.embeddedUpdateId.toLowerCase()}/${channel}`;
}
__name(keyFor, "keyFor");
function downloadUrl(tag, asset) {
  if (!otaTag.test(tag) || !fileName.test(asset)) throw new Error("Invalid release asset name or tag");
  return `https://github.com/${OTA_REPO}/releases/download/${tag}/${asset}`;
}
__name(downloadUrl, "downloadUrl");
function isReleaseAsset(value) {
  if (typeof value !== "string") return false;
  const prefix = `https://github.com/${OTA_REPO}/releases/download/`;
  if (!value.startsWith(prefix)) return false;
  const [tag, file, ...more] = value.slice(prefix.length).split("/");
  return more.length === 0 && otaTag.test(tag) && fileName.test(file);
}
__name(isReleaseAsset, "isReleaseAsset");
function validTime(time) {
  return typeof time === "string" && isoTime.test(time) && Number.isFinite(Date.parse(time));
}
__name(validTime, "validTime");
function validHead(head, channel) {
  return head != null && typeof head === "object" && otaTag.test(head.tag) && ipaTag.test(head.ipaTag) && head.tag.startsWith(`ota-${channel}-${head.ipaTag}-`) && validTime(head.createdAt) && (head.kind === "embedded" || head.kind === "update" && uuid.test(head.id) && sha256.test(head.manifestSha256));
}
__name(validHead, "validHead");
function parseIndex(value) {
  const index = JSON.parse(value);
  if (index?.schema !== 1 || !index.active || typeof index.active !== "object" || Array.isArray(index.active) || index.stablePatchTag !== null && (!otaTag.test(index.stablePatchTag) || !index.stablePatchTag.startsWith("ota-stable-"))) {
    throw new Error("Invalid OTA index");
  }
  for (const [key, head] of Object.entries(index.active)) {
    const [platform, nativeVersion, embeddedId, channel, ...more] = key.split("/");
    if (platform !== "ios" || !runtime.test(nativeVersion) || !uuid.test(embeddedId) || embeddedId !== embeddedId.toLowerCase() || !isChannel(channel) || more.length || !validHead(head, channel)) {
      throw new Error(`Invalid OTA index entry ${key}`);
    }
  }
  return index;
}
__name(parseIndex, "parseIndex");
function validAsset(asset) {
  return asset != null && fileName.test(asset.key) && assetHash.test(asset.hash) && mimeType.test(asset.contentType) && isReleaseAsset(asset.url) && (asset.fileExtension === void 0 || /^\.[a-zA-Z0-9]{1,16}$/.test(asset.fileExtension));
}
__name(validAsset, "validAsset");
function parseManifest(text, baseline, head, channel) {
  const manifest = JSON.parse(text);
  if (manifest?.id !== head.id || manifest.createdAt !== head.createdAt || manifest.runtimeVersion !== baseline.runtimeVersion || !validAsset(manifest.launchAsset) || !Array.isArray(manifest.assets) || !manifest.assets.every(validAsset) || manifest.metadata?.ipaTag !== head.ipaTag || manifest.metadata?.embeddedUpdateId !== baseline.embeddedUpdateId || manifest.metadata?.channel !== channel || !manifest.extra) {
    throw new Error("Manifest does not match the selected release");
  }
  const keys = [manifest.launchAsset.key, ...manifest.assets.map((asset) => asset.key)];
  if (new Set(keys).size !== keys.length) throw new Error("Manifest contains duplicate asset keys");
  return manifest;
}
__name(parseManifest, "parseManifest");

// src/index.ts
var indexTtl = 20;
var manifestTtl = 86400;
var maxJsonBytes = 1024 * 1024;
var responseHeaders = {
  "Cache-Control": "private, no-store, max-age=0",
  "Expo-Protocol-Version": "1",
  "Expo-SFV-Version": "0",
  Vary: "Accept, Expo-Protocol-Version, Expo-Expect-Signature, Expo-Platform, Expo-Runtime-Version, Expo-Embedded-Update-ID, Expo-Current-Update-ID, Expo-Channel-Name"
};
function accepts(header, contentType) {
  const media = contentType.split("/")[0];
  return header.toLowerCase().split(",").some((item) => {
    const [type, ...params] = item.trim().split(";");
    return (type === contentType || type === `${media}/*` || type === "*/*") && !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
  });
}
__name(accepts, "accepts");
function empty(status, headers = responseHeaders) {
  return new Response(null, { status, headers });
}
__name(empty, "empty");
function multipart(name, body) {
  const boundary = `u4-${crypto.randomUUID()}`;
  return new Response(
    `--${boundary}\r
Content-Disposition: form-data; name="${name}"\r
Content-Type: application/json\r
\r
${body}\r
--${boundary}--\r
`,
    { headers: { ...responseHeaders, "Content-Type": `multipart/mixed; boundary=${boundary}` } }
  );
}
__name(multipart, "multipart");
async function jsonFrom(origin, cachedPath, url, seconds, io, validate) {
  const key = new Request(new URL(`/_u4_cache/${cachedPath}`, origin));
  const cached = await io.cache?.match(key);
  const response = cached ?? await io.fetch(url);
  if (!response.ok || Number(response.headers.get("Content-Length")) > maxJsonBytes) {
    throw new Error("OTA storage unavailable");
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > maxJsonBytes) throw new Error("OTA JSON exceeded size limit");
  const data = await validate(bytes);
  if (!cached && io.cache && io.waitUntil) {
    const put = io.cache.put(key, new Response(bytes, {
      headers: { "Cache-Control": `public, max-age=${seconds}` }
    }));
    io.waitUntil(put.catch(() => void 0));
  }
  return data;
}
__name(jsonFrom, "jsonFrom");
async function handle(request, io) {
  const url = new URL(request.url);
  if (url.pathname !== MANIFEST_PATH) return empty(404);
  if (request.method !== "GET") return empty(405, { ...responseHeaders, Allow: "GET" });
  const header = request.headers;
  const accept = header.get("Accept") ?? "*/*";
  const mixed = accepts(accept, "multipart/mixed");
  const json = accepts(accept, "application/expo+json") ? "application/expo+json" : accepts(accept, "application/json") ? "application/json" : null;
  if (header.get("Expo-Protocol-Version") !== "1" || !json && !mixed || header.has("Expo-Expect-Signature")) return empty(406);
  const channel = header.get("Expo-Channel-Name");
  const runtimeVersion = header.get("Expo-Runtime-Version") ?? "";
  const embeddedUpdateId = header.get("Expo-Embedded-Update-ID")?.toLowerCase() ?? "";
  const current = header.get("Expo-Current-Update-ID")?.toLowerCase();
  if (header.get("Expo-Platform") !== "ios" || !isChannel(channel) || !runtime.test(runtimeVersion) || !uuid.test(embeddedUpdateId) || current !== void 0 && !uuid.test(current)) return empty(204);
  try {
    const index = await jsonFrom(
      url.origin,
      "index-v1",
      INDEX_URL,
      indexTtl,
      io,
      (bytes) => parseIndex(new TextDecoder().decode(bytes))
    );
    const baseline = { runtimeVersion, embeddedUpdateId };
    const head = index.active[keyFor(baseline, channel)];
    if (!head) return empty(204);
    if (head.kind === "embedded") {
      if (current === embeddedUpdateId) return empty(204);
      if (!mixed) return empty(406);
      return multipart("directive", JSON.stringify({
        type: "rollBackToEmbedded",
        parameters: { commitTime: head.createdAt }
      }));
    }
    if (current === head.id) return empty(204);
    const manifest = await jsonFrom(
      url.origin,
      `manifest-${head.manifestSha256}`,
      downloadUrl(head.tag, "manifest.json"),
      manifestTtl,
      io,
      async (bytes) => {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const hash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
        if (hash !== head.manifestSha256) throw new Error("OTA manifest hash mismatch");
        const text = new TextDecoder().decode(bytes);
        parseManifest(text, baseline, head, channel);
        return text;
      }
    );
    return mixed ? multipart("manifest", manifest) : new Response(manifest, {
      headers: { ...responseHeaders, "Content-Type": json }
    });
  } catch (error) {
    console.error("U4 OTA storage error", error instanceof Error ? error.message : String(error));
    return empty(503, { ...responseHeaders, "Retry-After": "30" });
  }
}
__name(handle, "handle");
var index_default = {
  fetch(request, _env, context) {
    return handle(request, {
      fetch: /* @__PURE__ */ __name((url, init) => fetch(url, init), "fetch"),
      cache: globalThis.caches?.default,
      waitUntil: /* @__PURE__ */ __name((promise) => context.waitUntil(promise), "waitUntil")
    });
  }
};
export {
  index_default as default,
  handle
};
//# sourceMappingURL=index.js.map
