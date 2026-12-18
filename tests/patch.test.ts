import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { git } from "../scripts/local.ts";
import { applyPatch, generatePatch } from "../scripts/patch.ts";

test("export and apply round-trip staged, unstaged and new binary edits without changing the original index", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "u4-ota-patch-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const source = join(directory, "source");
  const checkout = join(directory, "checkout");
  const currentFile = "apps/mobile/src/update.ts";
  const binaryFile = "apps/mobile/assets/[fixture] icon.png";
  const nativeFile = "apps/mobile/app.config.ts";
  git(directory, ["init", "-b", "main", source]);
  git(source, ["config", "user.email", "u4-ota@example.test"]);
  git(source, ["config", "user.name", "U4 OTA tests"]);
  mkdirSync(join(source, "apps/mobile/src"), { recursive: true });
  mkdirSync(join(source, "apps/mobile/assets"), { recursive: true });
  writeFileSync(join(source, currentFile), "export const update = 'embedded';\n");
  writeFileSync(join(source, nativeFile), "export default {};\n");
  git(source, ["add", "--all"]);
  git(source, ["commit", "-m", "IPA baseline"]);
  git(directory, ["clone", source, checkout]);

  writeFileSync(join(source, currentFile), "export const update = 'staged';\n");
  git(source, ["add", currentFile]);
  const staged = git(source, ["diff", "--cached"]);
  const edited = "export const update = 'working tree';\n";
  const binary = Buffer.from([0, 1, 2, 255, 0, 42]);
  writeFileSync(join(source, currentFile), edited);
  writeFileSync(join(source, binaryFile), binary);
  const patch = generatePatch(source);
  assert.equal(git(source, ["diff", "--cached"]), staged);
  applyPatch(checkout, patch, directory);
  assert.equal(readFileSync(join(checkout, currentFile), "utf8"), edited);
  assert.deepEqual(readFileSync(join(checkout, binaryFile)), binary);

  writeFileSync(join(source, nativeFile), "export default { incompatible: true };\n");
  assert.throws(() => generatePatch(source), /outside mobile source/);
  const forbidden = git(source, ["diff", "HEAD", "--", nativeFile]);
  const previous = git(checkout, ["status", "--porcelain"]);
  assert.throws(() => applyPatch(checkout, forbidden, directory), /outside mobile source/);
  assert.equal(git(checkout, ["status", "--porcelain"]), previous);
  assert.equal(readFileSync(join(checkout, nativeFile), "utf8"), "export default {};\n");
});
