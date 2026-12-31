import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  NPM_REPOSITORY_URL,
  WORKER_CONTROL_REF,
  WORKER_CONTROL_SHA,
  buildRequestId,
  normalizeRuntimeTargets,
  parseSha256Sums,
  parseUpdaterYaml,
  releaseAssetNames,
  releaseAssetPaths,
  resolveReleaseVersion,
  validateReleaseRequest,
  validateManifest,
  validateBundleDirectory,
  validateNpmMetadata,
  validateWebConfig,
} from "../scripts/lib/release-contract.mjs";

const sourceSha = "a".repeat(40);
const version = "0.0.33-nightly.20260816.90";
const installerSha512 = `${"A".repeat(86)}==`;
function manifest() {
  return {
    schemaVersion: 5,
    requestId: "dcr-123-1-nightly-aaaaaaaaaaaa",
    channel: "nightly",
    source: {
      repository: "B-DasApp/DasCode",
      repositoryId: "1178338180",
      ref: "refs/heads/dascode/main",
      sha: sourceSha,
      markerSha: null,
      workflow: {
        id: "244380781",
        path: ".github/workflows/release.yml",
        ref: WORKER_CONTROL_REF,
        sha: WORKER_CONTROL_SHA,
        implementationPath: ".github/workflows/release-worker.yml",
        implementationSha: WORKER_CONTROL_SHA,
        runId: "456",
        runAttempt: 1,
        headSha: WORKER_CONTROL_SHA,
      },
    },
    controller: {
      repository: "B-DasApp/DasCode-Releases",
      repositoryId: "1320700776",
      workflowSha: "c".repeat(40),
      runId: "123",
      runAttempt: 1,
    },
    release: {
      version,
      tag: `v${version}`,
      npmDistTag: "nightly",
      prerelease: true,
      makeLatest: false,
      hostedDomain: "nightly.code.bclouder.dev",
      desktopTargets: "windows-macos",
      runtimeTargets: [
        "darwin-arm64",
        "linux-x64",
        "linux-arm64",
        "win32-x64",
        "win32-arm64",
      ],
    },
    createdAt: "2026-08-16T12:00:00Z",
    files: [
      { path: "desktop/DasCode.exe", sha256: "1".repeat(64), sha512: installerSha512, size: 10, mediaType: "application/octet-stream", role: "desktop-installer" },
      { path: "desktop/nightly.yml", sha256: "2".repeat(64), size: 11, mediaType: "text/yaml", role: "desktop-updater-manifest" },
      { path: "desktop/DasCode.exe.blockmap", sha256: "3".repeat(64), size: 12, mediaType: "application/octet-stream", role: "desktop-blockmap" },
      { path: `desktop/DasCode-${version}-arm64.dmg`, sha256: "6".repeat(64), size: 16, mediaType: "application/x-apple-diskimage", role: "desktop-macos-dmg" },
      { path: `dascode-${version}-darwin-arm64.tar.gz`, sha256: "7".repeat(64), size: 17, mediaType: "application/octet-stream", role: "cli-archive" },
      { path: `dascode-${version}-linux-x64.tar.gz`, sha256: "8".repeat(64), size: 18, mediaType: "application/octet-stream", role: "cli-archive" },
      { path: `dascode-${version}-linux-arm64.tar.gz`, sha256: "9".repeat(64), size: 19, mediaType: "application/octet-stream", role: "cli-archive" },
      { path: `dascode-${version}-win32-x64.zip`, sha256: "a".repeat(64), size: 20, mediaType: "application/octet-stream", role: "cli-archive" },
      { path: `dascode-${version}-win32-arm64.zip`, sha256: "b".repeat(64), size: 21, mediaType: "application/octet-stream", role: "cli-archive" },
      { path: "npm/dascode.tgz", sha256: "4".repeat(64), size: 13, mediaType: "application/gzip", role: "npm-package" },
      { path: "web/vercel-prebuilt.tgz", sha256: "5".repeat(64), size: 14, mediaType: "application/gzip", role: "web-prebuilt" },
    ],
  };
}

const expected = {
  requestId: "dcr-123-1-nightly-aaaaaaaaaaaa",
  channel: "nightly",
  desktopTargets: "windows-macos",
  runtimeTargets: "darwin-arm64,linux-x64,linux-arm64,win32-x64,win32-arm64",
  sourceRef: "refs/heads/dascode/main",
  sourceSha,
  markerSha: null,
  version,
  workerRunId: "456",
  workerRunAttempt: 1,
  controllerRunId: "123",
  controllerRunAttempt: 1,
  controllerWorkflowSha: "c".repeat(40),
};

test("resolves channel-bound versions from public stable tags", () => {
  assert.equal(resolveReleaseVersion({ channel: "stable", sourceRef: "refs/tags/v1.2.3", runNumber: "9", now: "2026-08-16T00:00:00Z" }), "1.2.3");
  assert.equal(resolveReleaseVersion({ channel: "nightly", sourceRef: "refs/heads/dascode/main", runNumber: "9", now: "2026-08-16T00:00:00Z", latestStableTag: "v1.10.2" }), "1.10.3-nightly.20260816.9");
  assert.throws(() => resolveReleaseVersion({ channel: "canary", sourceRef: "refs/heads/dascode/feature", runNumber: "9", now: "2026-08-16T00:00:00Z", latestStableTag: "v1.2.3" }), /Unsupported channel/);
  assert.throws(() => resolveReleaseVersion({ channel: "nightly", sourceRef: "refs/heads/dascode/feature", runNumber: "9", now: "2026-08-16T00:00:00Z", latestStableTag: "v1.2.3" }), /refs\/heads\/dascode\/main/);
});

test("normalizes request-selected runtimes and preserves the Windows WSL dependency", () => {
  const request = validateReleaseRequest({
    channel: "nightly",
    desktopTargets: "windows",
    runtimeTargets: "win32-x64, linux-x64",
    sourceRef: "refs/heads/dascode/main",
    sourceSha,
    runNumber: "90",
    now: "2026-08-16T00:00:00Z",
    latestStableTag: "v0.0.32",
  });
  assert.equal(request.runtimeTargets, "linux-x64,win32-x64");
  assert.throws(
    () =>
      validateReleaseRequest({
        channel: "nightly",
        desktopTargets: "windows",
        runtimeTargets: "win32-x64",
        sourceRef: "refs/heads/dascode/main",
        sourceSha,
        runNumber: "90",
        now: "2026-08-16T00:00:00Z",
        latestStableTag: "v0.0.32",
      }),
    /linux-x64 for the embedded WSL runtime/,
  );
});

test("validates the exact cross-repository manifest identity", () => {
  assert.equal(validateManifest(manifest(), expected).release.npmDistTag, "nightly");
  const wrong = manifest();
  wrong.release.npmDistTag = "latest";
  assert.throws(() => validateManifest(wrong, expected), /crosses release channels/);
  const wrongBlockmap = manifest();
  wrongBlockmap.files.find((file) => file.role === "desktop-blockmap").path =
    "desktop/unrelated.exe.blockmap";
  assert.throws(() => validateManifest(wrongBlockmap, expected), /blockmap does not belong/);

  const wrongMacArchitecture = manifest();
  wrongMacArchitecture.files.find((file) => file.role === "desktop-macos-dmg").path =
    `desktop/DasCode-${version}-x64.dmg`;
  assert.throws(
    () => validateManifest(wrongMacArchitecture, expected),
    /exact channel version and arm64 architecture/,
  );
});

test("keeps Stable on the Windows-only desktop contract", () => {
  const value = manifest();
  value.channel = "stable";
  value.requestId = "dcr-123-1-stable-aaaaaaaaaaaa";
  value.source.ref = "refs/tags/v0.0.33";
  value.source.markerSha = null;
  value.release = {
    version: "0.0.33",
    tag: "v0.0.33",
    npmDistTag: "latest",
    prerelease: false,
    makeLatest: true,
    hostedDomain: "latest.code.bclouder.dev",
    desktopTargets: "windows",
    runtimeTargets: value.release.runtimeTargets,
  };
  value.files.find((file) => file.role === "desktop-updater-manifest").path =
    "desktop/latest.yml";
  value.files = value.files.filter((file) => file.role !== "desktop-macos-dmg");
  for (const file of value.files.filter((file) => file.role === "cli-archive")) {
    file.path = file.path.replace(version, value.release.version);
  }
  const stableExpected = {
    ...expected,
    requestId: value.requestId,
    channel: "stable",
    desktopTargets: "windows",
    sourceRef: value.source.ref,
    markerSha: null,
    version: value.release.version,
  };

  assert.equal(validateManifest(value, stableExpected).files.length, 10);
});

test("requires exactly one manual-install arm64 DMG for Nightly", () => {
  const value = manifest();
  value.channel = "nightly";
  value.requestId = "dcr-123-1-nightly-aaaaaaaaaaaa";
  value.source.ref = "refs/heads/dascode/main";
  value.source.markerSha = null;
  value.release = {
    version: "0.0.33-nightly.20260816.90",
    tag: "v0.0.33-nightly.20260816.90",
    npmDistTag: "nightly",
    prerelease: true,
    makeLatest: false,
    hostedDomain: "nightly.code.bclouder.dev",
    desktopTargets: "windows-macos",
    runtimeTargets: value.release.runtimeTargets,
  };
  value.files.find((file) => file.role === "desktop-updater-manifest").path =
    "desktop/nightly.yml";
  value.files.find((file) => file.role === "desktop-macos-dmg").path =
    `desktop/DasCode-${value.release.version}-arm64.dmg`;
  const nightlyExpected = {
    ...expected,
    requestId: value.requestId,
    channel: "nightly",
    desktopTargets: "windows-macos",
    sourceRef: value.source.ref,
    markerSha: null,
    version: value.release.version,
  };

  assert.equal(validateManifest(value, nightlyExpected).files.length, 11);

  const wrongArchitecture = structuredClone(value);
  wrongArchitecture.files.find((file) => file.role === "desktop-macos-dmg").path =
    `desktop/DasCode-${value.release.version}-x64.dmg`;
  assert.throws(
    () => validateManifest(wrongArchitecture, nightlyExpected),
    /exact channel version and arm64 architecture/,
  );

  const updaterLinkedDmg = structuredClone(value);
  updaterLinkedDmg.files.find((file) => file.role === "desktop-macos-dmg").sha512 =
    `${"B".repeat(86)}==`;
  assert.throws(
    () => validateManifest(updaterLinkedDmg, nightlyExpected),
    /must not carry updater/,
  );

  const names = releaseAssetNames(releaseAssetPaths("/release", value));
  assert.equal(names.length, 11);
  assert.ok(names.indexOf(`DasCode-${value.release.version}-arm64.dmg`) < names.indexOf("nightly.yml"));
});

test("keeps Windows-only Nightly bundles free of macOS release files", () => {
  const value = manifest();
  value.release.desktopTargets = "windows";
  value.files = value.files.filter((file) => file.role !== "desktop-macos-dmg");
  const windowsExpected = { ...expected, desktopTargets: "windows" };

  assert.equal(validateManifest(value, windowsExpected).files.length, 10);

  const includesMacos = structuredClone(value);
  includesMacos.files.push(manifest().files.find((file) => file.role === "desktop-macos-dmg"));
  assert.throws(() => validateManifest(includesMacos, windowsExpected), /files count is invalid/);
});

test("accepts only the exact request-selected runtime archives", () => {
  const value = manifest();
  value.release.runtimeTargets = ["linux-x64", "win32-x64"];
  value.files = value.files.filter(
    (file) =>
      file.role !== "cli-archive" ||
      file.path === `dascode-${version}-linux-x64.tar.gz` ||
      file.path === `dascode-${version}-win32-x64.zip`,
  );
  const selectedExpected = {
    ...expected,
    runtimeTargets: "win32-x64, linux-x64",
  };

  assert.deepEqual(normalizeRuntimeTargets(selectedExpected.runtimeTargets), [
    "linux-x64",
    "win32-x64",
  ]);
  assert.equal(validateManifest(value, selectedExpected).files.length, 8);

  const unexpectedTarget = structuredClone(value);
  unexpectedTarget.files.push(
    manifest().files.find(
      (file) => file.path === `dascode-${version}-linux-arm64.tar.gz`,
    ),
  );
  assert.throws(
    () => validateManifest(unexpectedTarget, selectedExpected),
    /files count is invalid/,
  );
});

test("requires npm trusted-publisher metadata and no lifecycle scripts", () => {
  validateNpmMetadata({ name: "@das-org/dascode", version: expected.version, repository: { type: "git", url: NPM_REPOSITORY_URL } }, expected.version);
  assert.throws(() => validateNpmMetadata({ name: "@das-org/dascode", version: expected.version, repository: { type: "git", url: NPM_REPOSITORY_URL }, scripts: {} }, expected.version), /lifecycle/);
  validateNpmMetadata({ name: "@das-org/dascode", version: expected.version, repository: { type: "git", url: NPM_REPOSITORY_URL }, publishConfig: { access: "public" } }, expected.version);
  assert.throws(() => validateNpmMetadata({ name: "@das-org/dascode", version: expected.version, repository: { type: "git", url: NPM_REPOSITORY_URL }, publishConfig: { access: "public", registry: "https://example.invalid" } }, expected.version), /Unexpected field/);
});

test("parses the updater subset used for independent linkage", () => {
  const parsed = parseUpdaterYaml(`version: ${expected.version}\nfiles:\n  - url: DasCode.exe\n    sha512: ${installerSha512}\n    size: 10\npath: DasCode.exe\nsha512: ${installerSha512}\nreleaseDate: '2026-08-16T12:00:00Z'\n`);
  assert.equal(parsed.files[0].size, 10);
  assert.equal(parsed.path, "DasCode.exe");
});

test("SHA256SUMS includes the manifest and rejects duplicates", () => {
  const sums = parseSha256Sums(`${"a".repeat(64)}  release-manifest.json\n${"b".repeat(64)}  npm/dascode.tgz\n${"c".repeat(64)}  dascode-${version}-linux-x64.tar.gz\n`);
  assert.equal(sums.size, 3);
  assert.throws(() => parseSha256Sums(`${"a".repeat(64)}  release-manifest.json\n${"b".repeat(64)}  release-manifest.json\n`), /Duplicate/);
});

test("request IDs bind run attempt, channel and source", () => {
  assert.equal(buildRequestId({ runId: "123", runAttempt: "2", channel: "nightly", sourceSha }), "dcr-123-2-nightly-aaaaaaaaaaaa");
});

test("maps release asset paths without forwarding array indexes as basename suffixes", () => {
  assert.deepEqual(
    releaseAssetNames([
      "/release/DasCode.exe",
      "/release/DasCode.exe.blockmap",
      "/release/nightly.yml",
    ]),
    ["DasCode.exe", "DasCode.exe.blockmap", "nightly.yml"],
  );
});

test("publishes the complete Nightly desktop and CLI set in deterministic order", () => {
  const names = releaseAssetNames(releaseAssetPaths("/release", manifest()));
  assert.equal(names.length, 11);
  assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length);

  const payloadIndexes = names
    .map((name, index) =>
      name.endsWith(".exe") ||
      name.endsWith(".dmg") ||
      name.endsWith(".tar.gz") ||
      name.endsWith(".zip")
        ? index
        : -1,
    )
    .filter((index) => index >= 0);
  const blockmapIndexes = names
    .map((name, index) => (name.endsWith(".blockmap") ? index : -1))
    .filter((index) => index >= 0);
  const metadataIndexes = [names.indexOf("SHA256SUMS"), names.indexOf("release-manifest.json")];
  const updaterIndexes = [names.indexOf("nightly.yml")];
  assert.ok(Math.max(...payloadIndexes) < Math.min(...blockmapIndexes));
  assert.ok(Math.max(...blockmapIndexes) < Math.min(...metadataIndexes));
  assert.ok(Math.max(...metadataIndexes) < Math.min(...updaterIndexes));
  assert.equal(names.at(-1), "nightly.yml");

  const unknownRole = manifest();
  unknownRole.files.find((file) => file.role === "desktop-installer").role =
    "desktop-unknown";
  assert.throws(
    () => releaseAssetPaths("/release", unknownRole),
    /Unsupported public release asset role/,
  );
});

test("requires the exact version-bound selected CLI archive targets", () => {
  const wrongExtension = manifest();
  wrongExtension.files.find(
    (file) => file.path === `dascode-${version}-linux-x64.tar.gz`,
  ).path = `dascode-${version}-linux-x64.zip`;
  assert.throws(
    () => validateManifest(wrongExtension, expected),
    /exact release version and supported targets/,
  );

  const missingTarget = manifest();
  missingTarget.files = missingTarget.files.filter(
    (file) => file.path !== `dascode-${version}-win32-x64.zip`,
  );
  assert.throws(() => validateManifest(missingTarget, expected), /files count is invalid/);
});

function webConfig() {
  const cookie = (channel) =>
    `dascode_web_channel=${channel}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`;
  return {
    version: 3,
    routes: [
      { src: "/__dascode/channel", has: [{ type: "query", key: "channel", value: "nightly" }], headers: { Location: "/", "Set-Cookie": cookie("nightly") }, status: 302 },
      { src: "/__dascode/channel", headers: { Location: "/", "Set-Cookie": cookie("latest") }, status: 302 },
      { src: "/(.*)", has: [{ type: "host", value: "code.bclouder.dev" }, { type: "cookie", key: "dascode_web_channel", value: "nightly" }], dest: "https://nightly.code.bclouder.dev/$1" },
      { src: "/(.*)", has: [{ type: "host", value: "code.bclouder.dev" }], dest: "https://latest.code.bclouder.dev/$1" },
      { handle: "filesystem" },
      { src: "/(.*)", dest: "/index.html" },
    ],
  };
}

test("requires the exact reviewed Vercel channel router", () => {
  const config = webConfig();
  assert.doesNotThrow(() => validateWebConfig(config));
  const malicious = structuredClone(config);
  malicious.routes[3].dest = "https://example.invalid/$1";
  assert.throws(() => validateWebConfig(malicious), /channel-isolated routes/);
});

test("partial and full downloads verify the checksum pin, exact inventory and payload digests", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "release-inputs-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const bundle = join(root, "bundle");
  mkdirSync(bundle);
  const pkg = join(root, "package");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "dist"));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({
    name: "@das-org/dascode", version, bin: { dascode: "./bin/dascode.mjs" },
    repository: { type: "git", url: NPM_REPOSITORY_URL },
  }));
  writeFileSync(join(pkg, "bin/dascode.mjs"), "launcher", { mode: 0o755 });
  writeFileSync(join(pkg, "dist/bin.mjs"), "entry");
  const output = join(root, ".vercel/output");
  mkdirSync(join(output, "static/__dascode"), { recursive: true });
  writeFileSync(join(output, "config.json"), JSON.stringify(webConfig()));
  writeFileSync(join(output, "static/__dascode/release.json"), JSON.stringify({
    schemaVersion: 1, channel: "nightly", version, sourceSha,
  }));
  const value = manifest();
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const archives = new Map();
  for (const [role, dir] of [["npm-package", "package"], ["web-prebuilt", ".vercel"]]) {
    const file = value.files.find((entry) => entry.role === role);
    const bytes = execFileSync("tar", ["-czf", "-", "-C", root, dir]);
    file.sha256 = sha256(bytes);
    file.size = bytes.length;
    archives.set(file.path, bytes);
  }
  const json = JSON.stringify(value);
  const sums = [`${sha256(json)}  release-manifest.json`, ...value.files.map((file) => `${file.sha256}  ${file.path}`)].join("\n") + "\n";
  const sumsSha256 = sha256(sums);
  const metadata = { scope: "metadata", sumsSha256 };
  const inputs = { scope: "inputs", sumsSha256 };
  writeFileSync(join(bundle, "release-manifest.json"), json);
  writeFileSync(join(bundle, "SHA256SUMS"), sums);
  assert.deepEqual(await validateBundleDirectory(bundle, expected, metadata), value);
  await assert.rejects(validateBundleDirectory(bundle, expected, { scope: "metadata" }), /digest mismatch/);
  await assert.rejects(validateBundleDirectory(bundle, expected, inputs), /missing or unlisted/);
  await assert.rejects(validateBundleDirectory(bundle, { ...expected, workerRunId: "999" }, metadata), /worker run ID/);
  const altered = sums.replace("1".repeat(64), "0".repeat(64));
  writeFileSync(join(bundle, "SHA256SUMS"), altered);
  await assert.rejects(validateBundleDirectory(bundle, expected, metadata), /digest mismatch/);
  await assert.rejects(validateBundleDirectory(bundle, expected, { ...metadata, sumsSha256: sha256(altered) }), /disagrees/);
  writeFileSync(join(bundle, "SHA256SUMS"), sums);
  for (const [path, bytes] of archives) {
    mkdirSync(join(bundle, path.split("/")[0]));
    writeFileSync(join(bundle, path), bytes);
  }
  assert.deepEqual(await validateBundleDirectory(bundle, expected, inputs), value);
  await assert.rejects(validateBundleDirectory(bundle, expected), /missing or unlisted/);
  await assert.rejects(validateBundleDirectory(bundle, expected, metadata), /missing or unlisted/);
  const webPath = join(bundle, "web/vercel-prebuilt.tgz");
  writeFileSync(webPath, Buffer.alloc(readFileSync(webPath).length));
  await assert.rejects(validateBundleDirectory(bundle, expected, inputs), /hash mismatch/);
  writeFileSync(webPath, archives.get("web/vercel-prebuilt.tgz"));

  const full = structuredClone(value);
  mkdirSync(join(bundle, "desktop"));
  const installer = full.files.find((file) => file.role === "desktop-installer");
  const installerBytes = Buffer.alloc(installer.size);
  installer.sha512 = createHash("sha512").update(installerBytes).digest("base64");
  for (const file of full.files) {
    if (archives.has(file.path)) continue;
    const bytes = file.role === "desktop-updater-manifest"
      ? Buffer.from(`version: ${version}\nfiles:\n  - url: DasCode.exe\n    sha512: ${installer.sha512}\n    size: 10\npath: DasCode.exe\nsha512: ${installer.sha512}\n`)
      : Buffer.alloc(file.size);
    file.sha256 = sha256(bytes);
    file.size = bytes.length;
    writeFileSync(join(bundle, file.path), bytes);
  }
  function writeFullMetadata() {
    const text = JSON.stringify(full);
    writeFileSync(join(bundle, "release-manifest.json"), text);
    writeFileSync(join(bundle, "SHA256SUMS"), [
      `${sha256(text)}  release-manifest.json`, ...full.files.map((file) => `${file.sha256}  ${file.path}`),
    ].join("\n") + "\n");
  }
  writeFullMetadata();
  assert.deepEqual(await validateBundleDirectory(bundle, expected), full);
  installer.sha512 = installerSha512;
  writeFullMetadata();
  await assert.rejects(validateBundleDirectory(bundle, expected), /File SHA-512 mismatch/);
});
