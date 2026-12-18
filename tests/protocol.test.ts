import assert from "node:assert/strict";
import { test } from "node:test";
import { handle } from "../worker/src/index.ts";
import {
  INDEX_URL, downloadUrl, keyFor, type Channel, type Manifest, type ReleaseIndex, type UpdateHead,
} from "../worker/src/model.ts";
import { digest, json } from "../scripts/local.ts";

const baseline = {
  runtimeVersion: "db4cdc0dd1bec305eb032fdf921fe98b8cf99298",
  embeddedUpdateId: "b608b2c1-1dc8-45a0-9f24-e4c961ca93cf",
};
const newer = { ...baseline, embeddedUpdateId: "ba9c6a03-4c03-4d4e-b6c2-8ea26ab37a50" };
const currentTag = "u4-v2.6.2";
const newerTag = "u4-v2.6.3-b2";
const stableID = "a1cd837b-36a1-48e0-83ff-31e888f9467c";
const betaID = "a9884125-9bef-41b6-9ea8-39ae743910e9";
const newerID = "f5ef5c11-f6e5-4bc9-9145-c990c8d23848";
const createdAt = "2026-12-18T02:05:00.000Z";

function fixture(build: typeof baseline, ipaTag: string, channel: Channel, id: string) {
  const tag = `ota-${channel}-${ipaTag}-${id.replaceAll("-", "")}`;
  const manifest: Manifest = {
    id, createdAt, runtimeVersion: build.runtimeVersion,
    launchAsset: { key: "launch", hash: "a".repeat(43), contentType: "application/javascript",
      url: downloadUrl(tag, "launch.hbc") },
    assets: [{ key: "font", hash: "b".repeat(43), contentType: "font/ttf",
      fileExtension: ".ttf", url: downloadUrl(tag, "font.ttf") }],
    metadata: { channel, ipaTag, embeddedUpdateId: build.embeddedUpdateId },
    extra: {},
  };
  const body = json(manifest);
  const head: UpdateHead = { kind: "update", tag, ipaTag, id, createdAt, manifestSha256: digest(body) };
  return { body, head, url: downloadUrl(tag, "manifest.json"), manifest };
}

function server() {
  const stable = fixture(baseline, currentTag, "stable", stableID);
  const beta = fixture(baseline, currentTag, "beta", betaID);
  const other = fixture(newer, newerTag, "stable", newerID);
  const index: ReleaseIndex = { schema: 1, stablePatchTag: stable.head.tag, active: {
    [keyFor(baseline, "stable")]: stable.head,
    [keyFor(baseline, "beta")]: beta.head,
    [keyFor(newer, "stable")]: other.head,
  } };
  const assets = new Map([stable, beta, other].map((item) => [item.url, item.body]));
  const fetched: string[] = [];
  const request = (overrides: HeadersInit = {}) => {
    const headers = new Headers({
      "Expo-Protocol-Version": "1",
      "Expo-Platform": "ios",
      "Expo-Channel-Name": "stable",
      "Expo-Runtime-Version": baseline.runtimeVersion,
      "Expo-Embedded-Update-ID": baseline.embeddedUpdateId,
      "Expo-Current-Update-ID": baseline.embeddedUpdateId,
      Accept: "application/expo+json",
    });
    new Headers(overrides).forEach((value, key) => headers.set(key, value));
    return handle(new Request("https://u4.example/v1/manifest", { headers }), {
      fetch: async (url) => {
        fetched.push(String(url));
        if (url === INDEX_URL) return new Response(json(index));
        return assets.has(String(url)) ? new Response(assets.get(String(url))) : new Response(null, { status: 404 });
      },
    });
  };
  return { request, stable, beta, other, index, assets, fetched };
}

test("an exact tuple serves its own update even when another IPA has the same fingerprint", async () => {
  const { request } = server();
  const stable = await request();
  assert.equal(stable.status, 200);
  assert.match(stable.headers.get("Cache-Control") ?? "", /no-store/);
  assert.equal((await stable.json()).id, stableID);
  assert.equal((await (await request({ "Expo-Channel-Name": "beta" })).json()).id, betaID);
  assert.equal((await (await request({ "Expo-Embedded-Update-ID": newer.embeddedUpdateId })).json()).id, newerID);
});

test("mismatched requests and the current update return an empty Expo 204 without downloading a manifest", async () => {
  const { request, fetched } = server();
  const requests: Record<string, string>[] = [
    { "Expo-Runtime-Version": "f".repeat(40) },
    { "Expo-Embedded-Update-ID": stableID },
    { "Expo-Embedded-Update-ID": "" },
    { "Expo-Channel-Name": "nightly" },
    { "Expo-Platform": "android" },
    { "Expo-Current-Update-ID": stableID },
    { "Expo-Channel-Name": "beta", "Expo-Embedded-Update-ID": newer.embeddedUpdateId },
  ];
  for (const headers of requests) {
    const response = await request(headers);
    assert.equal(response.status, 204);
    assert.equal(response.headers.get("Expo-Protocol-Version"), "1");
    assert.equal(response.headers.get("Expo-SFV-Version"), "0");
    assert.equal(response.headers.get("Content-Type"), null);
    assert.equal(await response.text(), "");
  }
  assert.ok(fetched.every((url) => url === INDEX_URL));
});

test("a rollback uses a multipart directive, then 204 once the embedded update is running", async () => {
  const { request, index, stable } = server();
  index.active[keyFor(baseline, "stable")] = { kind: "embedded",
    tag: stable.head.tag, ipaTag: currentTag, createdAt };
  assert.equal((await request()).status, 204);
  const rollback = await request({ Accept: "multipart/mixed", "Expo-Current-Update-ID": stableID });
  assert.equal(rollback.status, 200);
  assert.match(rollback.headers.get("Content-Type") ?? "", /^multipart\/mixed; boundary=/);
  assert.match(await rollback.text(), /name="directive"[\s\S]*"rollBackToEmbedded"[\s\S]*"commitTime"/);
  const beta = await request({ Accept: "multipart/mixed", "Expo-Channel-Name": "beta" });
  assert.match(await beta.text(), /name="manifest"/);
  assert.equal((await request({ "Expo-Expect-Signature": "sig" })).status, 406);
});

test("missing, corrupt, or misindexed manifests leave other baselines available", async () => {
  const { request, assets, stable, beta, index } = server();
  assets.set(stable.url, stable.body + " ");
  assert.equal((await request()).status, 503);
  assets.delete(stable.url);
  assert.equal((await request()).status, 503);
  assets.set(stable.url, beta.body);
  index.active[keyFor(baseline, "stable")] = {
    ...stable.head, manifestSha256: digest(beta.body), id: beta.head.id,
  };
  assert.equal((await request()).status, 503);
  assert.equal((await request({ "Expo-Channel-Name": "beta" })).status, 200);
});
