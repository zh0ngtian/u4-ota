import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  IPA_REPO, ipaTag, runtime, sha256, uuid, validTime,
  type BaselineIdentity,
} from "../worker/src/model.ts";
import { readPublic, release, savePublic } from "./github.ts";
import { assertClean, digest, git, gitSha, json, root, run, scratch, writeJson } from "./local.ts";
import { pushIndex } from "./store.ts";

const ipaAssetName = "U4-unsigned.ipa";
const publicKeys = [
  "T3CODE_RELAY_URL",
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
] as const;
type PublicKey = typeof publicKeys[number];
type FingerprintSource = { source: string; hash: string };
type Fingerprint = { hash: string; sources: FingerprintSource[]; workflow: string };
type PackagePins = { node: string; pnpm: string; expo: string; expoUpdates: string };
type BuildConfig = {
  appVariant: "production";
  u4Ios: true;
  expoNoDotenv: true;
  versionPolicy: "fingerprint";
  publicEnv: Partial<Record<PublicKey, string>>;
};
export type Baseline = BaselineIdentity & {
  schema: 1;
  ipaTag: string;
  ipaSha256: string;
  ipaBytes: number;
  ipaUrl: string;
  appVersion: string;
  buildNumber: string;
  bundleIdentifier: string;
  minimumIOS: string;
  embeddedCreatedAt: string;
  embeddedLaunchSha256: string;
  xcodeBuild: string;
  sdk: string;
  sourceCommit: string;
  upstreamCommit: string;
  lockSha256: string;
  config: BuildConfig;
  pins: PackagePins;
  fingerprint: Fingerprint | null;
};
type InspectedIPA = Omit<Baseline,
  "schema" | "ipaTag" | "ipaUrl" | "sourceCommit" | "upstreamCommit" | "lockSha256" |
  "config" | "pins" | "fingerprint"
>;

export function baselinePath(tag: string): string {
  if (!ipaTag.test(tag)) throw new Error(`Invalid IPA tag: ${tag}`);
  return `releases/ipa/${tag}/release.json`;
}

function readBaseline(text: string, tag: string): Baseline {
  const baseline = JSON.parse(text) as Baseline;
  if (baseline?.schema !== 1 || tag !== baseline.ipaTag || !gitSha.test(baseline.sourceCommit) ||
      !gitSha.test(baseline.upstreamCommit) || !sha256.test(baseline.lockSha256) ||
      !runtime.test(baseline.runtimeVersion) || !uuid.test(baseline.embeddedUpdateId) ||
      !validTime(baseline.embeddedCreatedAt) || !sha256.test(baseline.ipaSha256) ||
      !sha256.test(baseline.embeddedLaunchSha256) || baseline.bundleIdentifier !== "com.zh0ngtian.u4" ||
      baseline.config?.appVariant !== "production" || baseline.config.u4Ios !== true ||
      baseline.config.expoNoDotenv !== true || baseline.config.versionPolicy !== "fingerprint" ||
      !/^\d+\.\d+\.\d+$/.test(baseline.appVersion) ||
      !/^\d+$/.test(baseline.buildNumber) ||
      !(
        tag === `u4-v${baseline.appVersion}-b${baseline.buildNumber}` ||
        tag === `u4-v${baseline.appVersion}`
      )) {
    throw new Error(`Invalid IPA baseline record for ${tag}`);
  }
  return baseline;
}

export function loadBaseline(commit: string, tag: string): Baseline {
  return readBaseline(git(root, ["show", `${commit}:${baselinePath(tag)}`]), tag);
}

export function baselineTags(commit: string): string[] {
  return git(root, ["ls-tree", "-r", "--name-only", "-z", commit, "--", "releases/ipa"])
    .split("\0")
    .map((file) => /^releases\/ipa\/([^/]+)\/release\.json$/.exec(file)?.[1])
    .filter((tag): tag is string => tag !== undefined && ipaTag.test(tag));
}

function recipe(source: string, commit: string): BuildConfig {
  const envFile = git(source, ["show", `${commit}:.env.example`]);
  const publicEnv: BuildConfig["publicEnv"] = {};
  for (const line of envFile.split("\n")) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || !publicKeys.includes(match[1] as PublicKey)) continue;
    const key = match[1] as PublicKey;
    const value = match[2].replace(/^(["'])(.*)\1$/, "$2");
    if (value) publicEnv[key] = value;
  }
  const relay = publicEnv.T3CODE_RELAY_URL;
  if (relay) {
    const url = new URL(relay);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      throw new Error("Unsafe relay configuration for public IPA metadata");
    }
  }
  const key = publicEnv.T3CODE_CLERK_PUBLISHABLE_KEY;
  if (key && !/^pk_(?:live|test)_[A-Za-z0-9+/_=-]+$/.test(key)) {
    throw new Error("Clerk key is not a publishable key");
  }
  const template = publicEnv.T3CODE_CLERK_JWT_TEMPLATE;
  if (template && !/^[A-Za-z0-9_.-]+$/.test(template)) throw new Error("Invalid public JWT template name");
  return { appVariant: "production", u4Ios: true, expoNoDotenv: true, versionPolicy: "fingerprint", publicEnv };
}

export function buildEnv(baseline: Baseline): NodeJS.ProcessEnv {
  for (const key of ["EXPO_UPDATES_FINGERPRINT_OVERRIDE", "EXPO_UPDATES_WORKFLOW_OVERRIDE", "MOBILE_VERSION_POLICY"]) {
    if (process.env[key] !== undefined) throw new Error(`Remove ${key} before reproducing an IPA fingerprint`);
  }
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "DEVELOPER_DIR"]) {
    if (process.env[key] !== undefined) environment[key] = process.env[key];
  }
  for (const key of publicKeys) {
    if (baseline.config.publicEnv[key] !== undefined) environment[key] = baseline.config.publicEnv[key];
  }
  return {
    ...environment,
    CI: "1",
    APP_VARIANT: baseline.config.appVariant,
    T3CODE_IOS_U4: "1",
    EXPO_NO_DOTENV: "1",
    T3CODE_MOBILE_VERSION: baseline.appVersion,
  };
}

export function assertSource(source: string, baseline: Baseline): void {
  assertSourceRevision(source, baseline);
  assertClean(source);
}

export function assertSourceRevision(source: string, baseline: Baseline): void {
  if (realpathSync(git(source, ["rev-parse", "--show-toplevel"]).trim()) !== realpathSync(source) ||
      git(source, ["rev-parse", "HEAD"]).trim() !== baseline.sourceCommit ||
      digest(readFileSync(join(source, "pnpm-lock.yaml"))) !== baseline.lockSha256 ||
      json(recipe(source, baseline.sourceCommit)) !== json(baseline.config)) {
    throw new Error("The source commit, dependency lock, or public build recipe differs from the target IPA");
  }
}

function assertNode(source: string, baseline: Baseline, env: NodeJS.ProcessEnv): void {
  const version = run("node", ["--version"], { cwd: source, env }).trim();
  if (version !== `v${baseline.pins.node}`) {
    throw new Error(`Use Node ${baseline.pins.node} for this IPA, found ${version}`);
  }
}

export function assertToolchain(source: string, baseline: Baseline): NodeJS.ProcessEnv {
  const env = buildEnv(baseline);
  assertNode(source, baseline, env);
  const version = run("pnpm", ["--version"], { cwd: source, env }).trim();
  if (version !== baseline.pins.pnpm) {
    throw new Error(`Use pnpm ${baseline.pins.pnpm} for this IPA, found ${version}`);
  }
  return env;
}

export function installDependencies(source: string, baseline: Baseline): void {
  const env = assertToolchain(source, baseline);
  run("pnpm", ["install", "--frozen-lockfile"], { cwd: source, env, inherit: true });
}

export function getFingerprint(source: string, baseline: Baseline): Fingerprint {
  const app = join(source, "apps/mobile");
  const env = buildEnv(baseline);
  assertNode(app, baseline, env);
  const output = run("node", ["-e", `
    const { resolveRuntimeVersionAsync } = require("expo-updates/utils/build/resolveRuntimeVersionAsync");
    resolveRuntimeVersionAsync(process.cwd(), "ios", {}, {}).then(result => {
      console.log("U4_FINGERPRINT=" + JSON.stringify(result));
    }).catch(error => { console.error(error.message); process.exitCode = 1; });
  `], { cwd: app, env });
  const line = output.split("\n").find((line) => line.startsWith("U4_FINGERPRINT="));
  if (!line) throw new Error("Expo did not produce a Runtime Version");
  const result = JSON.parse(line.slice("U4_FINGERPRINT=".length)) as {
    runtimeVersion: string;
    workflow: string;
    fingerprintSources: Array<{ type: string; filePath?: string; id?: string; hash?: string; reasons: string[] }> | null;
  };
  if (!runtime.test(result.runtimeVersion) ||
      !result.fingerprintSources?.some((input) => input.reasons.includes("expoAutolinkingIos"))) {
    throw new Error("Expo did not compute the iOS fingerprint with native module autolinking");
  }
  const sources = result.fingerprintSources.map((input) => {
    const path = input.filePath ?? input.id ?? "(unknown)";
    const local = isAbsolute(path) ? relative(source, path) : path;
    return {
      source: `${input.type}:${local.startsWith("../") && isAbsolute(path) ? basename(path) : local}`,
      hash: input.hash ?? "",
    };
  });
  return { hash: result.runtimeVersion, sources, workflow: result.workflow };
}

export function verifyFingerprint(
  baseline: Baseline,
  observed: Fingerprint,
  expected: Fingerprint | null,
  directory: string,
  stage: string,
): void {
  writeJson(join(directory, `fingerprint-${stage}.json`), observed);
  if (observed.hash === baseline.runtimeVersion) return;
  const sources = new Map(expected?.sources.map(({ source, hash }) => [source, hash]));
  const current = new Map(observed.sources.map(({ source, hash }) => [source, hash]));
  const differences = [...new Set([...sources.keys(), ...current.keys()])]
    .filter((name) => sources.get(name) !== current.get(name))
    .map((name) => ({ source: name, ipa: sources.get(name), observed: current.get(name) }));
  const evidence = join(directory, `fingerprint-diff-${stage}.json`);
  writeJson(evidence, { expected: baseline.runtimeVersion, actual: observed.hash, differences });
  throw new Error(`iOS Runtime Version mismatch (${stage}): ${baseline.runtimeVersion} != ${observed.hash}. Evidence: ${evidence}`);
}

export function prepareSource(baseline: Baseline, destination: string): string {
  const source = resolve(destination);
  assertNode(root, baseline, buildEnv(baseline));
  if (existsSync(source)) throw new Error(`Checkout destination already exists: ${source}`);
  mkdirSync(dirname(source), { recursive: true });
  const pending = mkdtempSync(join(dirname(source), ".u4-checkout-"));
  try {
    git(pending, ["init", "-q"]);
    const url = `https://github.com/${IPA_REPO}.git`;
    git(pending, ["remote", "add", "origin", url]);
    git(pending, ["config", "remote.origin.promisor", "true"]);
    git(pending, ["config", "remote.origin.partialclonefilter", "blob:none"]);
    git(pending, ["config", "http.version", "HTTP/1.1"]);
    git(pending, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
    const ref = `refs/tags/${baseline.ipaTag}`;
    run("git", ["fetch", "--filter=blob:none", "--depth=1", "origin", `${ref}:${ref}`], {
      cwd: pending, inherit: true,
    });
    if (git(pending, ["rev-parse", `${ref}^{commit}`]).trim() !== baseline.sourceCommit) {
      throw new Error("The IPA tag no longer points to the recorded commit");
    }
    run("git", ["checkout", "--detach", baseline.sourceCommit], { cwd: pending, inherit: true });
    assertSource(pending, baseline);
    if (existsSync(source)) throw new Error(`Checkout destination already exists: ${source}`);
    renameSync(pending, source);
  } finally {
    rmSync(pending, { recursive: true, force: true });
  }
  installDependencies(source, baseline);
  return source;
}

export async function recordIPA(indexCommit: string, options: {
  tag: string; source: string; upstream: string; ipa?: string;
}): Promise<Baseline> {
  const { tag, source, upstream } = options;
  const path = baselinePath(tag);
  assertClean(source);
  if (!gitSha.test(upstream)) throw new Error("Use the full upstream commit SHA from the IPA build");
  const remote = `https://github.com/${IPA_REPO}.git`;
  const ref = `refs/tags/${tag}`;
  const tags = new Map(git(source, ["ls-remote", "--exit-code", remote, ref, `${ref}^{}`])
    .trim().split("\n").map((line) => {
      const [sha, name] = line.split("\t");
      return [name, sha];
    }));
  const sourceCommit = tags.get(`${ref}^{}`) ?? tags.get(ref);
  if (!sourceCommit || git(source, ["rev-parse", "HEAD"]).trim() !== sourceCommit) {
    throw new Error("The post-build checkout does not match the published IPA tag");
  }
  git(source, ["merge-base", "--is-ancestor", upstream, sourceCommit]);

  const publication = await release(IPA_REPO, tag);
  const attachment = publication.assets.find(({ name }) => name === ipaAssetName);
  const sidecar = publication.assets.find(({ name }) => name === `${ipaAssetName}.sha256`);
  if (publication.draft || !attachment || !sidecar ||
      attachment.browser_download_url !== `https://github.com/${IPA_REPO}/releases/download/${tag}/${ipaAssetName}`) {
    throw new Error("Expected a published U4 IPA and checksum attachment");
  }
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, `ipa-${tag}-`));
  const ipa = options.ipa ?? join(directory, ipaAssetName);
  if (!options.ipa) await savePublic(attachment.browser_download_url, ipa);
  const inspected = JSON.parse(run("python3", [join(root, "scripts/inspect-ipa.py"), ipa])) as InspectedIPA;
  const checksum = await readPublic(sidecar.browser_download_url, 1024);
  if (attachment.size !== inspected.ipaBytes || attachment.digest !== `sha256:${inspected.ipaSha256}` ||
      checksum.toString("utf8").trim().split(/\s+/)[0] !== inspected.ipaSha256) {
    throw new Error("IPA bytes do not match the published digest and checksum file");
  }
  const pkg = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  const mobile = JSON.parse(readFileSync(join(source, "apps/mobile/package.json"), "utf8"));
  const baseline = readBaseline(json({
    schema: 1,
    ...inspected,
    ipaTag: tag,
    ipaUrl: attachment.browser_download_url,
    sourceCommit,
    upstreamCommit: upstream,
    lockSha256: digest(readFileSync(join(source, "pnpm-lock.yaml"))),
    config: recipe(source, sourceCommit),
    pins: { node: pkg.engines.node, pnpm: pkg.packageManager.split("@").at(-1),
      expo: mobile.dependencies.expo, expoUpdates: mobile.dependencies["expo-updates"] },
    fingerprint: null,
  }), tag);
  writeJson(join(directory, "release.json"), baseline);

  const catalogPaths = git(root, ["ls-tree", "-r", "--name-only", indexCommit, "--", "releases/ipa"])
    .trim().split("\n").filter(Boolean);
  for (const file of catalogPaths) {
    const recorded = JSON.parse(git(root, ["show", `${indexCommit}:${file}`])) as Baseline;
    if (file === path && recorded.ipaSha256 !== baseline.ipaSha256) {
      throw new Error(`The recorded IPA for ${tag} differs from the published attachment`);
    }
    if (file !== path && recorded.embeddedUpdateId === baseline.embeddedUpdateId) {
      throw new Error(`${tag} and ${recorded.ipaTag} reuse the same Embedded Update ID`);
    }
  }
  let fingerprintError: unknown;
  try {
    const observed = getFingerprint(source, baseline);
    verifyFingerprint(baseline, observed, null, directory, "ipa");
    baseline.fingerprint = observed;
  } catch (error) {
    fingerprintError = error;
  }
  writeJson(join(directory, "release.json"), baseline);
  const previous = catalogPaths.includes(path) ? loadBaseline(indexCommit, tag) : null;
  if (previous && (previous.sourceCommit !== baseline.sourceCommit ||
      previous.upstreamCommit !== baseline.upstreamCommit ||
      previous.lockSha256 !== baseline.lockSha256)) throw new Error("Recorded IPA provenance differs");
  if (!previous || (!previous.fingerprint && baseline.fingerprint)) {
    const commit = pushIndex(root, indexCommit, { [path]: json(baseline) }, `chore: record IPA baseline ${tag}`);
    console.log(`Recorded ${tag} at ${commit}: ${baseline.runtimeVersion}`);
  } else {
    console.log(`Baseline ${tag} is already recorded`);
  }
  if (fingerprintError) throw fingerprintError;
  return baseline;
}
