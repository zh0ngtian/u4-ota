import {
  INDEX_URL,
  MANIFEST_PATH,
  downloadUrl,
  isChannel,
  keyFor,
  parseIndex,
  parseManifest,
  runtime,
  uuid,
} from "./model.ts";

const indexTtl = 20;
const manifestTtl = 86400;
const maxJsonBytes = 1024 * 1024;
const responseHeaders = {
  "Cache-Control": "private, no-store, max-age=0",
  "Expo-Protocol-Version": "1",
  "Expo-SFV-Version": "0",
  Vary: "Accept, Expo-Protocol-Version, Expo-Expect-Signature, Expo-Platform, Expo-Runtime-Version, Expo-Embedded-Update-ID, Expo-Current-Update-ID, Expo-Channel-Name",
};

type WorkerIO = {
  fetch: typeof fetch;
  cache?: Cache;
  waitUntil?(promise: Promise<unknown>): void;
};

function accepts(header: string, contentType: string): boolean {
  const media = contentType.split("/")[0];
  return header.toLowerCase().split(",").some((item) => {
    const [type, ...params] = item.trim().split(";");
    return (type === contentType || type === `${media}/*` || type === "*/*") &&
      !params.some((param) => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(param));
  });
}

function empty(status: number, headers: HeadersInit = responseHeaders): Response {
  return new Response(null, { status, headers });
}

function multipart(name: "manifest" | "directive", body: string): Response {
  const boundary = `u4-${crypto.randomUUID()}`;
  return new Response(
    `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--\r\n`,
    { headers: { ...responseHeaders, "Content-Type": `multipart/mixed; boundary=${boundary}` } },
  );
}

async function jsonFrom<T>(
  origin: string,
  cachedPath: string,
  url: string,
  seconds: number,
  io: WorkerIO,
  validate: (data: Uint8Array<ArrayBuffer>) => T | Promise<T>,
): Promise<T> {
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
      headers: { "Cache-Control": `public, max-age=${seconds}` },
    }));
    io.waitUntil(put.catch(() => undefined));
  }
  return data;
}

export async function handle(request: Request, io: WorkerIO): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== MANIFEST_PATH) return empty(404);
  if (request.method !== "GET") return empty(405, { ...responseHeaders, Allow: "GET" });
  const header = request.headers;
  const accept = header.get("Accept") ?? "*/*";
  const mixed = accepts(accept, "multipart/mixed");
  const json = accepts(accept, "application/expo+json") ? "application/expo+json"
    : accepts(accept, "application/json") ? "application/json" : null;
  if (header.get("Expo-Protocol-Version") !== "1" || (!json && !mixed) ||
      header.has("Expo-Expect-Signature")) return empty(406);

  const channel = header.get("Expo-Channel-Name");
  const runtimeVersion = header.get("Expo-Runtime-Version") ?? "";
  const embeddedUpdateId = header.get("Expo-Embedded-Update-ID")?.toLowerCase() ?? "";
  const current = header.get("Expo-Current-Update-ID")?.toLowerCase();
  if (header.get("Expo-Platform") !== "ios" || !isChannel(channel) || !runtime.test(runtimeVersion) ||
      !uuid.test(embeddedUpdateId) || (current !== undefined && !uuid.test(current))) return empty(204);

  try {
    const index = await jsonFrom(url.origin, "index-v1", INDEX_URL, indexTtl, io,
      (bytes) => parseIndex(new TextDecoder().decode(bytes)));
    const baseline = { runtimeVersion, embeddedUpdateId };
    const head = index.active[keyFor(baseline, channel)];
    if (!head) return empty(204);
    if (head.kind === "embedded") {
      if (current === embeddedUpdateId) return empty(204);
      if (!mixed) return empty(406);
      return multipart("directive", JSON.stringify({
        type: "rollBackToEmbedded",
        parameters: { commitTime: head.createdAt },
      }));
    }
    if (current === head.id) return empty(204);

    const manifest = await jsonFrom(
      url.origin, `manifest-${head.manifestSha256}`, downloadUrl(head.tag, "manifest.json"),
      manifestTtl, io, async (bytes) => {
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        const hash = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
        if (hash !== head.manifestSha256) throw new Error("OTA manifest hash mismatch");
        const text = new TextDecoder().decode(bytes);
        parseManifest(text, baseline, head, channel);
        return text;
      },
    );
    return mixed ? multipart("manifest", manifest) : new Response(manifest, {
      headers: { ...responseHeaders, "Content-Type": json! },
    });
  } catch (error) {
    console.error("U4 OTA storage error", error instanceof Error ? error.message : String(error));
    return empty(503, { ...responseHeaders, "Retry-After": "30" });
  }
}

export default {
  fetch(request: Request, _env: unknown, context: { waitUntil(promise: Promise<unknown>): void }) {
    return handle(request, {
      fetch: (url, init) => fetch(url, init),
      cache: (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default,
      waitUntil: (promise) => context.waitUntil(promise),
    });
  },
};
