import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { INDEX_PATH } from "../worker/src/model.ts";
import { git, json } from "../scripts/local.ts";
import { emptyIndex, indexRef, initializeIndex, pushIndex } from "../scripts/store.ts";

test("an out-of-date publisher cannot change either the release index or the source branch", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "u4-ota-race-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const remote = join(directory, "origin.git");
  const local = join(directory, "local");
  git(directory, ["init", "--bare", remote]);
  git(directory, ["init", "-b", "main", local]);
  git(local, ["config", "user.email", "u4-ota@example.test"]);
  git(local, ["config", "user.name", "U4 OTA tests"]);
  git(local, ["remote", "add", "origin", remote]);
  git(local, ["commit", "--allow-empty", "-m", "stable source"]);
  git(local, ["push", "origin", "main"]);
  const main = git(local, ["rev-parse", "HEAD"]).trim();
  const original = initializeIndex(local);
  git(local, ["commit", "--allow-empty", "-m", "attempted source update"]);
  const contender = git(local, ["rev-parse", "HEAD"]).trim();
  const winner = pushIndex(local, original, { [INDEX_PATH]: json(emptyIndex) }, "verified update");
  assert.throws(() => pushIndex(local, original, { [INDEX_PATH]: json(emptyIndex) }, "stale update",
    { branch: "main", previous: main, commit: contender }), /Remote .* changed/);
  assert.equal(git(remote, ["rev-parse", indexRef]).trim(), winner);
  assert.equal(git(remote, ["rev-parse", "main"]).trim(), main);
  const next = pushIndex(local, winner, { [INDEX_PATH]: json(emptyIndex) }, "activate with source",
    { branch: "main", previous: main, commit: contender });
  assert.equal(git(remote, ["rev-parse", indexRef]).trim(), next);
  assert.equal(git(remote, ["rev-parse", "main"]).trim(), contender);
});
