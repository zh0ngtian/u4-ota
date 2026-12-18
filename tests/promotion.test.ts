import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Baseline } from "../scripts/baseline.ts";
import { digest, git, json } from "../scripts/local.ts";
import { promotedManifest } from "../scripts/releases.ts";
import { commitFiles, emptyIndex, indexedPublications } from "../scripts/store.ts";
import { INDEX_PATH, downloadUrl, keyFor, type Manifest, type UpdateHead } from "../worker/src/model.ts";

test("promotes an indexed beta using the exact reviewed patch and original immutable asset URLs", (t) => {
  const repo = mkdtempSync(join(tmpdir(), "u4-ota-promotion-"));
  t.after(() => rmSync(repo, { recursive: true }));
  git(repo, ["init"]);
  git(repo, ["config", "user.email", "u4-ota@example.test"]);
  git(repo, ["config", "user.name", "U4 OTA tests"]);
  const baseline = {
    ipaTag: "u4-v2.6.2",
    runtimeVersion: "c".repeat(40),
    embeddedUpdateId: "11111111-1111-4111-8111-111111111111",
    embeddedLaunchSha256: digest("embedded"),
  } as Baseline;
  const key = keyFor(baseline, "beta");
  const id = "22222222-2222-4222-8222-222222222222";
  const tag = `ota-beta-${baseline.ipaTag}-${id.replaceAll("-", "")}`;
  const createdAt = "2026-12-18T10:00:00.000Z";
  const launchAsset = {
    key: "launch", hash: Buffer.from(digest("beta"), "hex").toString("base64url"),
    contentType: "application/javascript", url: downloadUrl(tag, "launch.hbc"),
  };
  const manifest: Manifest = {
    id, createdAt, runtimeVersion: baseline.runtimeVersion, launchAsset,
    assets: [{ ...launchAsset, key: "resource", url: downloadUrl(tag, "asset.png") }],
    metadata: { channel: "beta", ipaTag: baseline.ipaTag, embeddedUpdateId: baseline.embeddedUpdateId },
    extra: {},
  };
  const head: UpdateHead = { kind: "update", id, createdAt, tag, ipaTag: baseline.ipaTag, manifestSha256: digest(json(manifest)) };
  const patch = "reviewed mobile patch";
  const beta = { manifest, receipt: {
    schema: 1 as const, channel: "beta" as const, baseline, head,
    patchCommit: "b".repeat(40), patchSha256: digest(patch), stablePatchTag: null,
  } };
  const initial = commitFiles(repo, null, { [INDEX_PATH]: json(emptyIndex) }, "empty index");
  const activation = commitFiles(repo, initial, { [INDEX_PATH]: json({ ...emptyIndex, active: { [key]: head } }) }, "activate beta");
  const current = commitFiles(repo, activation, { [INDEX_PATH]: json(emptyIndex) }, "retire beta");
  const next = { id: "33333333-3333-4333-8333-333333333333", createdAt: "2026-12-18T11:00:00.000Z" };
  assert.throws(() => promotedManifest(baseline, beta, patch, indexedPublications(repo, initial, tag).get(tag), next), /never activated/);
  const indexEntry = indexedPublications(repo, current, tag).get(tag);
  const stable = promotedManifest(baseline, beta, patch, indexEntry, next);
  assert.equal(stable.id, next.id);
  assert.equal(stable.createdAt, next.createdAt);
  assert.equal(stable.metadata.channel, "stable");
  assert.equal(stable.runtimeVersion, manifest.runtimeVersion);
  assert.deepEqual(stable.launchAsset, manifest.launchAsset);
  assert.deepEqual(stable.assets, manifest.assets);
  assert.equal(manifest.metadata.channel, "beta");
  assert.throws(() => promotedManifest(baseline, beta, "different reviewed patch", indexEntry, next), /must match/);
  const smoke = { ...beta, receipt: { ...beta.receipt, patchSha256: digest("") } };
  assert.throws(() => promotedManifest(baseline, smoke, patch, indexEntry, next), /smoke/);
});
