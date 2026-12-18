import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { digest, root, run } from "../scripts/local.ts";

test("IPA inspection reads binary plists, the fingerprint file, and the embedded timestamp", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "u4-ipa-fixture-"));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, "fixture.ipa");
  const fingerprint = "db4cdc0dd1bec305eb032fdf921fe98b8cf99298";
  const embedded = "b608b2c1-1dc8-45a0-9f24-e4c961ca93cf";
  run("python3", ["-c", `
import json, plistlib, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w') as z:
    r = 'Payload/U4.app/'
    z.writestr(r + 'Info.plist', plistlib.dumps({
        'CFBundleIdentifier': 'com.zh0ngtian.u4', 'CFBundleShortVersionString': '2.6.2',
        'CFBundleVersion': '1', 'MinimumOSVersion': '18.0', 'T3CustomAppUpdatesEnabled': True,
        'DTXcodeBuild': '27B52', 'DTSDKName': 'iphoneos27.2'
    }, fmt=plistlib.FMT_BINARY))
    z.writestr(r + 'Expo.plist', plistlib.dumps({'EXUpdatesRuntimeVersion': 'file:fingerprint',
       'EXUpdatesEnabled': True}))
    z.writestr(r + 'EXUpdates.bundle/fingerprint', sys.argv[2] + '\\n')
    z.writestr(r + 'EXUpdates.bundle/app.manifest', json.dumps({'id': sys.argv[3], 'commitTime': 1797557691400}))
    z.writestr(r + 'main.jsbundle', b'fixture bytecode')
  `, path, fingerprint, embedded]);
  const record = JSON.parse(run("python3", [join(root, "scripts/inspect-ipa.py"), path]));
  assert.equal(record.runtimeVersion, fingerprint);
  assert.equal(record.embeddedUpdateId, embedded);
  assert.equal(record.embeddedCreatedAt, "2026-12-18T01:34:51.400Z");
  assert.equal(record.embeddedLaunchSha256, digest("fixture bytecode"));
});
