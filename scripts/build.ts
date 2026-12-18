import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  downloadUrl, type Asset, type Channel, type Manifest,
} from "../worker/src/model.ts";
import {
  assertSource, buildEnv, getFingerprint, installDependencies, prepareSource, verifyFingerprint, type Baseline,
} from "./baseline.ts";
import type { Upload } from "./github.ts";
import { digest, git, run, scratch, writeJson } from "./local.ts";

export const patchPath = "patches/u4.patch";
const contentTypes: Record<string, string> = {
  aac: "audio/aac", avif: "image/avif", gif: "image/gif", heic: "image/heic",
  jpeg: "image/jpeg", jpg: "image/jpeg", json: "application/json", mp3: "audio/mpeg",
  mp4: "video/mp4", m4a: "audio/mp4", otf: "font/otf", pdf: "application/pdf",
  png: "image/png", svg: "image/svg+xml", ttf: "font/ttf", wav: "audio/wav",
  webp: "image/webp", woff: "font/woff", woff2: "font/woff2",
};

export function readPatch(repo: string, commit: string): string {
  return git(repo, ["ls-tree", "--name-only", commit, "--", patchPath]).trim()
    ? git(repo, ["show", `${commit}:${patchPath}`])
    : "";
}

export function expoAsset(exportDir: string, file: string, ext: string, tag: string, launch = false) {
  const path = resolve(exportDir, file);
  if (!path.startsWith(resolve(exportDir) + sep) || !/^[a-z0-9]{1,16}$/.test(ext)) {
    throw new Error(`Invalid Metro export asset: ${file}`);
  }
  const bytes = readFileSync(path);
  const hex = digest(bytes);
  const name = launch ? `launch-${hex}.hbc` : `asset-${hex}.${ext}`;
  const contentType = launch ? "application/javascript" : (contentTypes[ext] ?? "application/octet-stream");
  const key = createHash("md5").update(bytes).digest("hex");
  const asset: Asset = {
    key,
    hash: Buffer.from(hex, "hex").toString("base64url"),
    contentType,
    ...(launch ? {} : { fileExtension: `.${ext}` }),
    url: downloadUrl(tag, name),
  };
  const upload: Upload = { name, path, contentType };
  return { asset, upload };
}

function publicExpoConfig(app: string, baseline: Baseline) {
  const config = JSON.parse(run(join(app, "node_modules/.bin/expo"), ["config", "--type", "public", "--json"], {
    cwd: app, env: buildEnv(baseline),
  }));
  if (config.ios?.bundleIdentifier !== baseline.bundleIdentifier || config.version !== baseline.appVersion ||
      config.extra?.u4IosBuild !== true || config.extra?.appVariant !== "production") {
    throw new Error("Resolved Expo configuration is not the target U4 build");
  }
  return {
    name: config.name,
    slug: config.slug,
    version: config.version,
    scheme: config.scheme,
    platforms: config.platforms,
    ios: { bundleIdentifier: baseline.bundleIdentifier, buildNumber: baseline.buildNumber },
    runtimeVersion: config.runtimeVersion,
    extra: {
      u4IosBuild: true,
      appVariant: baseline.config.appVariant,
      iosPersonalTeamBuild: false,
      relay: { url: config.extra.relay?.url ?? null },
      clerk: { publishableKey: config.extra.clerk?.publishableKey ?? null,
        jwtTemplate: config.extra.clerk?.jwtTemplate ?? null },
      eas: config.extra.eas ? { projectId: config.extra.eas.projectId,
        observe: { endpointUrl: config.extra.eas.observe?.endpointUrl } } : undefined,
    },
  };
}

function applyPatch(source: string, patch: string, directory: string) {
  const patchFile = join(directory, "u4.patch");
  writeFileSync(patchFile, patch);
  git(source, ["apply", "--check", "--index", patchFile]);
  git(source, ["apply", "--index", patchFile]);
  const files = git(source, ["diff", "--name-only", "-z", "HEAD"]).split("\0").filter(Boolean);
  const unsafe = files.filter((file) => !(
    file.startsWith("apps/mobile/src/") || file.startsWith("apps/mobile/assets/") ||
    file.startsWith("packages/client-runtime/src/") || file.startsWith("packages/shared/src/")
  ));
  if (unsafe.length) throw new Error(`OTA patch changes files outside mobile source and client code: ${unsafe.join(", ")}`);
  if (!files.length) throw new Error("OTA patch did not change the source");
}

export function buildUpdate(options: {
  baseline: Baseline; channel: Channel; source?: string; patch: string;
  tag: string; id: string; createdAt: string; baselineSmoke: boolean;
}) {
  const { baseline, channel, patch, tag, id, createdAt, baselineSmoke } = options;
  if (!patch && !(channel === "beta" && baselineSmoke)) {
    throw new Error("There is no OTA patch. Only beta accepts an explicit --baseline-smoke build.");
  }
  if (patch && baselineSmoke) throw new Error("Use --baseline-smoke only for the unpatched beta verification");
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, `${tag}-`));
  console.log(`Build evidence: ${directory}`);
  const source = options.source ? resolve(options.source) : prepareSource(baseline, join(directory, "source"));
  assertSource(source, baseline);
  if (options.source) installDependencies(source, baseline);
  const before = getFingerprint(source, baseline);
  verifyFingerprint(baseline, before, baseline.fingerprint, directory, "before");
  if (patch) applyPatch(source, patch, directory);
  const after = getFingerprint(source, baseline);
  verifyFingerprint(baseline, after, before, directory, "after");
  console.log(`Verified iOS Runtime Version ${after.hash}`);

  const app = join(source, "apps/mobile");
  const env = buildEnv(baseline);
  const vp = join(source, "node_modules/.bin/vp");
  const testFiles = ["apps/mobile/app.config.test.ts", "apps/mobile/src/features/updates/app-updates.test.ts"];
  if (patch) {
    const touchedTests = git(source, ["diff", "--name-only", "--diff-filter=ACMR", "HEAD"])
      .split("\n").filter((file) => /\.test\.[cm]?[jt]sx?$/.test(file));
    testFiles.push(...touchedTests);
  }
  run(vp, ["test", "run", ...new Set(testFiles)], { cwd: source, env, inherit: true });
  const expoClient = publicExpoConfig(app, baseline);
  const dist = join(directory, "export");
  run(join(app, "node_modules/.bin/expo"),
    ["export", "--platform", "ios", "--output-dir", dist, "--dump-assetmap", "--max-workers", "4"],
    { cwd: app, env, inherit: true });
  const { bundle, assets } = JSON.parse(readFileSync(join(dist, "metadata.json"), "utf8")).fileMetadata.ios as {
    bundle: string;
    assets: Array<{ path: string; ext: string }>;
  };
  const launch = expoAsset(dist, bundle, "hbc", tag, true);
  const bytecode = readFileSync(launch.upload.path);
  if (bytecode.subarray(0, 8).toString("hex") !== "c61fbc03c103191f") {
    throw new Error("Expo export did not produce an iOS Hermes bundle");
  }
  if (channel === "stable" && digest(bytecode) === baseline.embeddedLaunchSha256) {
    throw new Error("The stable update is identical to the embedded bundle");
  }
  const selected = new Map<string, ReturnType<typeof expoAsset>>();
  for (const item of assets) {
    const compiled = expoAsset(dist, item.path, item.ext.toLowerCase(), tag);
    const existing = selected.get(compiled.asset.key);
    if (existing && existing.asset.url !== compiled.asset.url) {
      throw new Error(`Metro asset ${basename(item.path)} shares a key with a different asset`);
    }
    selected.set(compiled.asset.key, compiled);
  }
  const bundled = [launch, ...selected.values()];
  const manifest: Manifest = {
    id,
    createdAt,
    runtimeVersion: after.hash,
    launchAsset: launch.asset,
    assets: [...selected.values()].map(({ asset }) => asset),
    metadata: { channel, ipaTag: baseline.ipaTag, embeddedUpdateId: baseline.embeddedUpdateId },
    extra: { expoClient, eas: expoClient.extra.eas },
  };
  const manifestFile = join(directory, "manifest.json");
  writeJson(manifestFile, manifest);
  copyFileSync(join(source, "LICENSE"), join(directory, "T3Code-LICENSE.txt"));
  return {
    directory,
    manifest,
    files: [
      { name: "manifest.json", path: manifestFile, contentType: "application/json" },
      { name: "T3Code-LICENSE.txt", path: join(directory, "T3Code-LICENSE.txt"), contentType: "text/plain" },
      ...bundled.map(({ upload }) => upload),
    ],
  };
}
