import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

export const CONTROLLER_REPOSITORY = "B-DasApp/DasCode-Releases";
export const CONTROLLER_REPOSITORY_ID = "1320700776";
export const SOURCE_REPOSITORY = "B-DasApp/DasCode";
export const SOURCE_REPOSITORY_ID = "1178338180";
export const WORKER_WORKFLOW_PATH = ".github/workflows/release.yml";
export const WORKER_IMPLEMENTATION_PATH = ".github/workflows/release-worker.yml";
export const WORKER_WORKFLOW_ID = "244380781";
export const WORKER_CONTROL_REF = "refs/heads/dascode/release-worker-controller";
export const WORKER_CONTROL_SHA = "c28f38a141761d5c1f10a530cf423caf44f99a16";
export const NPM_PACKAGE_NAME = "@das-org/dascode";
export const NPM_REPOSITORY_URL =
  "git+https://github.com/B-DasApp/DasCode-Releases.git";

const shaPattern = /^[0-9a-f]{40}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;
const sha512Pattern = /^[A-Za-z0-9+/]{86}==$/u;
const stableVersionPattern = /^\d+\.\d+\.\d+$/u;
const requestIdPattern = /^[A-Za-z0-9._-]{1,128}$/u;
const safeBundlePathPattern = /^(desktop|npm|web)\/[A-Za-z0-9][A-Za-z0-9._+@/-]*$/u;
const safeCliArchivePathPattern = /^dascode-[A-Za-z0-9][A-Za-z0-9.+-]*-(?:darwin-arm64|linux-(?:x64|arm64)|win32-(?:x64|arm64))\.(?:tar\.gz|zip)$/u;
const roles = new Set([
  "desktop-installer",
  "desktop-updater-manifest",
  "desktop-blockmap",
  "desktop-macos-dmg",
  "cli-archive",
  "npm-package",
  "web-prebuilt",
]);
const desktopTargets = new Set(["windows", "windows-macos"]);
export const RUNTIME_TARGETS = [
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
  "win32-arm64",
];
const runtimeTargetSet = new Set(RUNTIME_TARGETS);

const releaseAssetRoleOrder = new Map([
  ["desktop-installer", 0],
  ["desktop-macos-dmg", 0],
  ["cli-archive", 0],
  ["desktop-blockmap", 1],
  ["release-metadata", 2],
  ["desktop-updater-manifest", 3],
]);

function invariant(condition, message) {
  if (!condition) throw new Error(message);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(record, required, optional = []) {
  invariant(isRecord(record), "Expected an object.");
  const allowed = new Set([...required, ...optional]);
  for (const key of required) {
    invariant(Object.hasOwn(record, key), `Missing required field: ${key}.`);
  }
  for (const key of Object.keys(record)) {
    invariant(allowed.has(key), `Unexpected field: ${key}.`);
  }
}

function normalizedPositiveInteger(value, name) {
  const text = String(value);
  invariant(/^[1-9]\d*$/u.test(text), `${name} must be a positive integer.`);
  return text;
}

function validateFullGitRef(ref) {
  invariant(ref.startsWith("refs/"), "source_ref must be a full refs/... Git ref.");
  invariant(ref.length <= 240, "source_ref is too long.");
  invariant(!/[\x00-\x20\x7f~^:?*[\\]/u.test(ref), "source_ref contains an unsafe character.");
  invariant(!ref.includes("..") && !ref.includes("@{") && !ref.includes("//"), "source_ref is malformed.");
  invariant(!ref.endsWith("/") && !ref.endsWith("."), "source_ref has an invalid ending.");
  for (const part of ref.split("/")) {
    invariant(part !== "" && part !== "." && part !== "..", "source_ref has an invalid path segment.");
    invariant(!part.endsWith(".lock"), "source_ref may not contain a .lock segment.");
  }
}

function parseStableVersionTag(tag) {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/u.exec(tag);
  return match ? match.slice(1).map(Number) : undefined;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

export function resolveReleaseVersion({ channel, sourceRef, runNumber, now, latestStableTag }) {
  invariant(["stable", "nightly"].includes(channel), `Unsupported channel: ${channel}.`);
  validateFullGitRef(sourceRef);

  if (channel === "stable") {
    const match = /^refs\/tags\/v(\d+\.\d+\.\d+)$/u.exec(sourceRef);
    invariant(match, "Stable releases require source_ref refs/tags/vX.Y.Z.");
    return match[1];
  }

  invariant(sourceRef === "refs/heads/dascode/main", "Nightly releases require refs/heads/dascode/main.");

  const stableVersion = parseStableVersionTag(latestStableTag);
  invariant(stableVersion, "The latest published Stable release must use a vX.Y.Z tag.");
  const [major, minor, patch] = stableVersion;
  const date = new Date(now);
  invariant(!Number.isNaN(date.valueOf()), "Invalid release timestamp.");
  const datePart = date.toISOString().slice(0, 10).replaceAll("-", "");
  const build = normalizedPositiveInteger(runNumber, "run number");
  return `${major}.${minor}.${patch + 1}-${channel}.${datePart}.${build}`;
}

export function validateReleaseRequest({
  channel,
  desktopTargets: requestedDesktopTargets,
  runtimeTargets: requestedRuntimeTargets,
  sourceRef,
  sourceSha,
  runNumber,
  now,
  latestStableTag,
}) {
  invariant(desktopTargets.has(requestedDesktopTargets), "Unsupported desktop targets.");
  invariant(
    channel !== "stable" || requestedDesktopTargets === "windows",
    "Stable releases require Windows-only desktop targets.",
  );
  const selectedRuntimeTargets = normalizeRuntimeTargets(
    requestedRuntimeTargets,
    requestedDesktopTargets,
  );
  invariant(shaPattern.test(sourceSha), "source_sha must be a full lowercase 40-character commit SHA.");
  const version = resolveReleaseVersion({
    channel,
    sourceRef,
    runNumber,
    now,
    latestStableTag,
  });
  return {
    channel,
    desktopTargets: requestedDesktopTargets,
    runtimeTargets: selectedRuntimeTargets.join(","),
    sourceRef,
    sourceSha,
    version,
    tag: `v${version}`,
    npmDistTag: channel === "stable" ? "latest" : channel,
    prerelease: channel !== "stable",
    makeLatest: channel === "stable",
  };
}

export function normalizeRuntimeTargets(value, requestedDesktopTargets = "windows") {
  invariant(typeof value === "string" && value !== "", "Runtime targets must not be empty.");
  const requested = value.split(",").map((target) => target.trim());
  invariant(requested.every((target) => target !== ""), "Runtime targets contain an empty entry.");
  invariant(new Set(requested).size === requested.length, "Runtime targets contain a duplicate entry.");
  for (const target of requested) {
    invariant(runtimeTargetSet.has(target), `Unsupported runtime target: ${target}.`);
  }
  const selected = RUNTIME_TARGETS.filter((target) => requested.includes(target));
  invariant(selected.length > 0, "At least one runtime target is required.");
  invariant(
    !requestedDesktopTargets.includes("windows") || selected.includes("linux-x64"),
    "Windows desktop releases require linux-x64 for the embedded WSL runtime.",
  );
  return selected;
}

export function buildRequestId({ runId, runAttempt, channel, sourceSha }) {
  const id = `dcr-${normalizedPositiveInteger(runId, "controller run ID")}-${normalizedPositiveInteger(runAttempt, "controller run attempt")}-${channel}-${sourceSha.slice(0, 12)}`;
  invariant(requestIdPattern.test(id), "Generated request ID is invalid.");
  return id;
}

export function releaseAssetNames(paths) {
  return paths.map((path) => basename(path));
}

export function releaseAssetGroups(root, manifest) {
  const entries = [
    { path: join(root, "release-manifest.json"), role: "release-metadata" },
    { path: join(root, "SHA256SUMS"), role: "release-metadata" },
    ...manifest.files
      .filter((file) => file.role.startsWith("desktop-") || file.role === "cli-archive")
      .map((file) => ({ path: join(root, file.path), role: file.role })),
  ];
  const groups = [];
  for (const entry of entries) {
    const priority = releaseAssetRoleOrder.get(entry.role);
    invariant(priority !== undefined, `Unsupported public release asset role: ${entry.role}.`);
    (groups[priority] ??= []).push(entry.path);
  }
  return groups.filter(Boolean).map((group) => group.sort());
}

export function releaseAssetPaths(root, manifest) {
  return releaseAssetGroups(root, manifest).flat();
}

function validatePath(path) {
  invariant(
    safeBundlePathPattern.test(path) || safeCliArchivePathPattern.test(path),
    `Unsafe or unsupported bundle path: ${path}.`,
  );
  invariant(!path.includes("//") && !path.includes(".."), `Unsafe bundle path: ${path}.`);
  invariant(path.split("/").every((part) => part !== "" && part !== "." && part !== ".."), `Unsafe bundle path: ${path}.`);
}

function validateVersionForChannel(channel, version) {
  const pattern =
    channel === "stable"
      ? stableVersionPattern
      : new RegExp(`^\\d+\\.\\d+\\.\\d+-${channel}\\.\\d{8}\\.\\d+$`, "u");
  invariant(pattern.test(version), `Release version ${version} does not belong to ${channel}.`);
}

export function validateManifest(manifest, expected) {
  exactKeys(manifest, ["schemaVersion", "requestId", "channel", "source", "controller", "release", "createdAt", "files"]);
  invariant(manifest.schemaVersion === 5, "Unsupported release manifest schemaVersion.");
  invariant(manifest.requestId === expected.requestId && requestIdPattern.test(manifest.requestId), "Manifest requestId mismatch.");
  invariant(manifest.channel === expected.channel, "Manifest channel mismatch.");
  invariant(!Number.isNaN(Date.parse(manifest.createdAt)), "Manifest createdAt is invalid.");

  exactKeys(manifest.source, ["repository", "repositoryId", "ref", "sha", "markerSha", "workflow"]);
  invariant(manifest.source.repository === SOURCE_REPOSITORY, "Manifest source repository mismatch.");
  invariant(String(manifest.source.repositoryId) === SOURCE_REPOSITORY_ID, "Manifest source repository ID mismatch.");
  invariant(manifest.source.ref === expected.sourceRef, "Manifest source ref mismatch.");
  invariant(manifest.source.sha === expected.sourceSha && shaPattern.test(manifest.source.sha), "Manifest source SHA mismatch.");
  invariant(manifest.source.markerSha === expected.markerSha, "Manifest source marker SHA mismatch.");
  invariant(manifest.source.markerSha === null, "Stable and Nightly manifests cannot carry a source marker SHA.");
  exactKeys(
    manifest.source.workflow,
    ["id", "path", "ref", "sha", "implementationPath", "implementationSha", "runId", "runAttempt", "headSha"],
  );
  invariant(String(manifest.source.workflow.id) === WORKER_WORKFLOW_ID, "Manifest worker workflow ID mismatch.");
  invariant(manifest.source.workflow.path === WORKER_WORKFLOW_PATH, "Manifest worker workflow path mismatch.");
  invariant(manifest.source.workflow.ref === WORKER_CONTROL_REF, "Manifest worker-control ref mismatch.");
  invariant(
    manifest.source.workflow.implementationPath === WORKER_IMPLEMENTATION_PATH,
    "Manifest worker implementation path mismatch.",
  );
  invariant(manifest.source.workflow.implementationSha === WORKER_CONTROL_SHA, "Manifest worker implementation SHA mismatch.");
  invariant(String(manifest.source.workflow.runId) === String(expected.workerRunId), "Manifest worker run ID mismatch.");
  invariant(Number(manifest.source.workflow.runAttempt) === 1 && Number(expected.workerRunAttempt) === 1, "Manifest worker run attempt must be one.");
  invariant(manifest.source.workflow.headSha === WORKER_CONTROL_SHA, "Manifest worker head SHA mismatch.");
  invariant(manifest.source.workflow.sha === WORKER_CONTROL_SHA, "Manifest worker workflow SHA mismatch.");

  exactKeys(manifest.controller, ["repository", "repositoryId", "workflowSha", "runId", "runAttempt"]);
  invariant(manifest.controller.repository === CONTROLLER_REPOSITORY, "Manifest controller repository mismatch.");
  invariant(String(manifest.controller.repositoryId) === CONTROLLER_REPOSITORY_ID, "Manifest controller repository ID mismatch.");
  invariant(manifest.controller.workflowSha === expected.controllerWorkflowSha, "Manifest controller workflow SHA mismatch.");
  invariant(String(manifest.controller.runId) === String(expected.controllerRunId), "Manifest controller run ID mismatch.");
  invariant(Number(manifest.controller.runAttempt) === Number(expected.controllerRunAttempt), "Manifest controller run attempt mismatch.");

  exactKeys(manifest.release, ["version", "tag", "npmDistTag", "prerelease", "makeLatest", "hostedDomain", "desktopTargets", "runtimeTargets"]);
  validateVersionForChannel(manifest.channel, manifest.release.version);
  invariant(manifest.release.version === expected.version, "Manifest release version mismatch.");
  invariant(manifest.release.tag === `v${expected.version}`, "Manifest release tag mismatch.");
  const expectedDistTag = manifest.channel === "stable" ? "latest" : manifest.channel;
  invariant(manifest.release.npmDistTag === expectedDistTag, "Manifest npm dist-tag crosses release channels.");
  invariant(manifest.release.prerelease === (manifest.channel !== "stable"), "Manifest prerelease flag mismatch.");
  invariant(manifest.release.makeLatest === (manifest.channel === "stable"), "Manifest latest-release flag mismatch.");
  invariant(desktopTargets.has(manifest.release.desktopTargets), "Manifest desktop targets are invalid.");
  invariant(manifest.release.desktopTargets === expected.desktopTargets, "Manifest desktop targets mismatch.");
  invariant(
    manifest.channel !== "stable" || manifest.release.desktopTargets === "windows",
    "Stable manifests require Windows-only desktop targets.",
  );
  const expectedRuntimeTargets = normalizeRuntimeTargets(
    expected.runtimeTargets,
    manifest.release.desktopTargets,
  );
  invariant(Array.isArray(manifest.release.runtimeTargets), "Manifest runtime targets are invalid.");
  invariant(
    JSON.stringify(manifest.release.runtimeTargets) === JSON.stringify(expectedRuntimeTargets),
    "Manifest runtime targets mismatch.",
  );
  const expectedDomain = `${manifest.channel === "stable" ? "latest" : manifest.channel}.code.bclouder.dev`;
  invariant(manifest.release.hostedDomain === expectedDomain, "Manifest hosted domain crosses release channels.");

  const includesMacos = manifest.release.desktopTargets === "windows-macos";
  const expectedCliArchivePaths = new Set(
    expectedRuntimeTargets.map((target) => {
      const extension = target.startsWith("win32-") ? "zip" : "tar.gz";
      return `dascode-${manifest.release.version}-${target}.${extension}`;
    }),
  );
  const expectedFileCount = 5 + expectedRuntimeTargets.length + Number(includesMacos);
  invariant(Array.isArray(manifest.files) && manifest.files.length === expectedFileCount, "Manifest files count is invalid.");
  const seenPaths = new Set();
  const seenCaseInsensitivePaths = new Set();
  const roleCounts = new Map();
  let totalSize = 0;
  for (const file of manifest.files) {
    exactKeys(file, ["path", "sha256", "size", "mediaType", "role"], ["sha512"]);
    validatePath(file.path);
    invariant(!seenPaths.has(file.path), `Duplicate manifest path: ${file.path}.`);
    const folded = file.path.toLowerCase();
    invariant(!seenCaseInsensitivePaths.has(folded), `Case-colliding manifest path: ${file.path}.`);
    seenPaths.add(file.path);
    seenCaseInsensitivePaths.add(folded);
    invariant(sha256Pattern.test(file.sha256), `Invalid SHA-256 for ${file.path}.`);
    invariant(Number.isSafeInteger(file.size) && file.size > 0 && file.size <= 3 * 1024 ** 3, `Invalid size for ${file.path}.`);
    totalSize += file.size;
    invariant(totalSize <= 8 * 1024 ** 3, "Bundle is too large.");
    invariant(typeof file.mediaType === "string" && /^[\x21-\x7e]{1,128}$/u.test(file.mediaType), `Invalid media type for ${file.path}.`);
    invariant(roles.has(file.role), `Unsupported release role: ${file.role}.`);
    roleCounts.set(file.role, (roleCounts.get(file.role) ?? 0) + 1);
    if (file.role === "desktop-installer") {
      invariant(file.path.startsWith("desktop/") && file.path.endsWith(".exe"), "Desktop installer must be a desktop/*.exe file.");
      invariant(sha512Pattern.test(file.sha512 ?? ""), "Desktop installer requires a base64 SHA-512.");
    }
    if (file.role === "desktop-blockmap") invariant(file.path.startsWith("desktop/") && file.path.endsWith(".blockmap"), "Desktop blockmap path is invalid.");
    if (file.role === "desktop-updater-manifest") invariant(file.path === `desktop/${expectedDistTag}.yml`, "Updater manifest does not match the release channel.");
    if (file.role === "desktop-macos-dmg") {
      const expectedDmgPath =
        manifest.channel === "nightly"
          ? `desktop/DasCode-${manifest.release.version}-arm64.dmg`
          : undefined;
      invariant(
        expectedDmgPath !== undefined && file.path === expectedDmgPath,
        "macOS DMG path does not match the exact channel version and arm64 architecture.",
      );
      invariant(file.mediaType === "application/x-apple-diskimage", "macOS DMG media type is invalid.");
      invariant(!Object.hasOwn(file, "sha512"), "Manual-install macOS DMGs must not carry updater SHA-512 metadata.");
    }
    if (file.role === "cli-archive") {
      invariant(
        expectedCliArchivePaths.has(file.path),
        "CLI archive path does not match the exact release version and supported targets.",
      );
      invariant(file.mediaType === "application/octet-stream", "CLI archive media type is invalid.");
      invariant(!Object.hasOwn(file, "sha512"), "CLI archives must not carry updater SHA-512 metadata.");
    }
    if (file.role === "npm-package") invariant(/^npm\/[A-Za-z0-9@._+-]+\.tgz$/u.test(file.path), "npm package path is invalid.");
    if (file.role === "web-prebuilt") invariant(file.path === "web/vercel-prebuilt.tgz", "Web prebuilt path is invalid.");
  }
  invariant((roleCounts.get("desktop-installer") ?? 0) === 1, "Bundle must have exactly one desktop installer.");
  invariant((roleCounts.get("desktop-updater-manifest") ?? 0) === 1, "Bundle must have one channel updater manifest.");
  invariant((roleCounts.get("desktop-blockmap") ?? 0) === 1, "Bundle must have exactly one desktop blockmap.");
  invariant(
    (roleCounts.get("cli-archive") ?? 0) === expectedRuntimeTargets.length,
    "Bundle must have exactly the selected CLI archives.",
  );
  invariant((roleCounts.get("npm-package") ?? 0) === 1, "Bundle must have exactly one npm package.");
  invariant((roleCounts.get("web-prebuilt") ?? 0) === 1, "Bundle must have exactly one web prebuilt archive.");
  const expectedMacRoleCounts = new Map([
    ["desktop-macos-dmg", includesMacos ? 1 : 0],
  ]);
  for (const [role, count] of expectedMacRoleCounts) {
    invariant((roleCounts.get(role) ?? 0) === count, `${manifest.channel} bundle has an invalid ${role} count.`);
  }
  const actualCliArchivePaths = new Set(
    manifest.files.filter((file) => file.role === "cli-archive").map((file) => file.path),
  );
  invariant(
    actualCliArchivePaths.size === expectedCliArchivePaths.size &&
      [...expectedCliArchivePaths].every((path) => actualCliArchivePaths.has(path)),
    "Bundle CLI archive targets are incomplete.",
  );
  const installer = manifest.files.find((file) => file.role === "desktop-installer");
  const blockmap = manifest.files.find((file) => file.role === "desktop-blockmap");
  invariant(blockmap.path === `${installer.path}.blockmap`, "Desktop blockmap does not belong to the sole installer.");
  return manifest;
}

export function parseSha256Sums(text) {
  const result = new Map();
  invariant(text.endsWith("\n"), "SHA256SUMS must end with a newline.");
  for (const line of text.split("\n").slice(0, -1)) {
    const match = /^([0-9a-f]{64})  (release-manifest\.json|dascode-[A-Za-z0-9][A-Za-z0-9.+-]*-(?:darwin-arm64|linux-(?:x64|arm64)|win32-(?:x64|arm64))\.(?:tar\.gz|zip)|(?:desktop|npm|web)\/[A-Za-z0-9][A-Za-z0-9._+@/-]*)$/u.exec(line);
    invariant(match, "Malformed SHA256SUMS line.");
    if (match[2] !== "release-manifest.json") validatePath(match[2]);
    invariant(!result.has(match[2]), `Duplicate SHA256SUMS path: ${match[2]}.`);
    result.set(match[2], match[1]);
  }
  return result;
}

// The installer has two independent digests. Stream it from disk only once.
async function fileDigests(path, includeSha512 = false) {
  const sha256 = createHash("sha256");
  const sha512 = includeSha512 ? createHash("sha512") : undefined;
  for await (const chunk of createReadStream(path)) {
    sha256.update(chunk);
    sha512?.update(chunk);
  }
  return { sha256: sha256.digest("hex"), sha512: sha512?.digest("base64") };
}

export async function sha256File(path) {
  return (await fileDigests(path)).sha256;
}

function yamlScalar(value) {
  const trimmed = value.trim();
  invariant(trimmed !== "" && !/[\x00-\x1f]/u.test(trimmed), "Updater YAML contains an invalid scalar.");
  if (trimmed.startsWith('"')) return JSON.parse(trimmed);
  if (trimmed.startsWith("'")) {
    invariant(trimmed.endsWith("'"), "Updater YAML has an unterminated scalar.");
    return trimmed.slice(1, -1).replaceAll("''", "'");
  }
  invariant(!/[#[\]{}&,*!|>@`]/u.test(trimmed), "Updater YAML uses unsupported syntax.");
  return trimmed;
}

export function parseUpdaterYaml(text) {
  invariant(!text.includes("\r") && !text.includes("\t"), "Updater YAML must use LF and spaces.");
  const result = { files: [] };
  let currentFile;
  for (const rawLine of text.split("\n")) {
    if (rawLine === "" || /^#/.test(rawLine)) continue;
    let match = /^(version|path|sha512|releaseDate):\s*(.+)$/u.exec(rawLine);
    if (match) {
      invariant(!Object.hasOwn(result, match[1]), `Duplicate updater field: ${match[1]}.`);
      result[match[1]] = yamlScalar(match[2]);
      currentFile = undefined;
      continue;
    }
    if (rawLine === "files:") {
      invariant(!result.sawFiles, "Duplicate updater files field.");
      result.sawFiles = true;
      currentFile = undefined;
      continue;
    }
    match = /^  - url:\s*(.+)$/u.exec(rawLine);
    if (match && result.sawFiles) {
      currentFile = { url: yamlScalar(match[1]) };
      result.files.push(currentFile);
      continue;
    }
    match = /^    (sha512|size):\s*(.+)$/u.exec(rawLine);
    if (match && currentFile) {
      invariant(!Object.hasOwn(currentFile, match[1]), `Duplicate updater file field: ${match[1]}.`);
      currentFile[match[1]] = yamlScalar(match[2]);
      continue;
    }
    throw new Error("Updater YAML contains an unexpected line.");
  }
  invariant(
    typeof result.version === "string" && result.sawFiles === true && result.files.length >= 1 && result.files.length <= 20,
    "Updater YAML shape is invalid.",
  );
  const files = result.files.map((file) => {
    invariant(typeof file.url === "string" && file.url !== "", "Updater YAML file URL is invalid.");
    invariant(sha512Pattern.test(file.sha512 ?? ""), "Updater YAML file SHA-512 is invalid.");
    invariant(/^[1-9]\d*$/u.test(file.size ?? ""), "Updater YAML file size is invalid.");
    const size = Number(file.size);
    invariant(Number.isSafeInteger(size), "Updater YAML file size is invalid.");
    return { ...file, size };
  });
  invariant(new Set(files.map((file) => file.url.toLowerCase())).size === files.length, "Updater YAML has duplicate or case-colliding file URLs.");
  if (Object.hasOwn(result, "releaseDate")) {
    invariant(!Number.isNaN(Date.parse(result.releaseDate)), "Updater YAML releaseDate is invalid.");
  }
  return { ...result, files };
}

export function validateWindowsUpdaterMetadata(text, manifest, root) {
  const updater = parseUpdaterYaml(text);
  const installers = manifest.files.filter((file) => file.role === "desktop-installer");
  invariant(installers.length === 1, "Updater linkage currently requires exactly one installer.");
  const installer = installers[0];
  const installerName = basename(installer.path);
  invariant(updater.files.length === 1, "Windows updater manifest must contain exactly one installer.");
  const updaterFile = updater.files[0];
  invariant(updater.version === manifest.release.version, "Updater version mismatch.");
  invariant(updater.path === installerName && updaterFile.url === installerName, "Updater installer filename mismatch.");
  invariant(updater.sha512 === installer.sha512 && updaterFile.sha512 === installer.sha512, "Updater SHA-512 mismatch.");
  invariant(updaterFile.size === installer.size, "Updater installer size mismatch.");
  return { installer, absoluteInstaller: join(root, installer.path) };
}

export const validateUpdaterMetadata = validateWindowsUpdaterMetadata;

function listFiles(root) {
  const files = [];
  const visit = (directory) => {
    for (const name of readdirSync(directory)) {
      const absolute = join(directory, name);
      const stat = lstatSync(absolute);
      invariant(!stat.isSymbolicLink(), `Bundle may not contain symlinks: ${name}.`);
      if (stat.isDirectory()) visit(absolute);
      else {
        invariant(stat.isFile(), `Bundle contains a non-file entry: ${name}.`);
        files.push(relative(root, absolute).split(sep).join("/"));
      }
    }
  };
  visit(root);
  return files.sort();
}

const inspector = fileURLToPath(new URL("../inspect-tar.py", import.meta.url));
const inspectOptions = { encoding: "utf8", maxBuffer: 2 * 1024 * 1024, timeout: 120_000 };
const execFileAsync = promisify(execFile);

export function validateNpmMetadata(packageJson, expectedVersion) {
  invariant(isRecord(packageJson), "npm package.json must be an object.");
  invariant(packageJson.name === NPM_PACKAGE_NAME, `npm package name must be ${NPM_PACKAGE_NAME}.`);
  invariant(packageJson.version === expectedVersion, "npm package version mismatch.");
  invariant(isRecord(packageJson.repository), "npm repository metadata must use an object.");
  invariant(packageJson.repository.type === "git", "npm repository.type must be git.");
  invariant(packageJson.repository.url === NPM_REPOSITORY_URL, `npm repository.url must be ${NPM_REPOSITORY_URL}.`);
  invariant(!Object.hasOwn(packageJson.repository, "directory"), "npm repository.directory is forbidden.");
  invariant(!Object.hasOwn(packageJson, "scripts"), "npm package lifecycle scripts are forbidden.");
  if (Object.hasOwn(packageJson, "publishConfig")) {
    invariant(isRecord(packageJson.publishConfig), "npm package publishConfig must be an object.");
    exactKeys(packageJson.publishConfig, ["access"]);
    invariant(packageJson.publishConfig.access === "public", "npm package publishConfig may only set public access.");
  }
}

export function validateNpmArchive(path, expectedVersion, _expectedDesktopTargets) {
  const inspected = JSON.parse(execFileSync("python3", [inspector, "npm", path], inspectOptions));
  invariant(isRecord(inspected), "npm archive inspection is invalid.");
  exactKeys(inspected, ["packageJson", "launcherFiles"]);
  validateNpmMetadata(inspected.packageJson, expectedVersion);
  invariant(inspected.packageJson.bin?.dascode === "./bin/dascode.mjs", "npm launcher bin is invalid.");
  for (const key of ["dependencies", "optionalDependencies"]) {
    invariant(!Object.hasOwn(inspected.packageJson, key), "npm launcher must have no runtime dependencies.");
  }
  invariant(isRecord(inspected.launcherFiles), "npm launcher inventory is invalid.");
  exactKeys(inspected.launcherFiles, ["package/bin/dascode.mjs", "package/dist/bin.mjs"]);
  for (const [path, entry] of Object.entries(inspected.launcherFiles)) {
    invariant(isRecord(entry), `npm launcher record is invalid: ${path}.`);
    exactKeys(entry, ["mode", "size"]);
    invariant(Number.isSafeInteger(entry.size) && entry.size > 0, "npm launcher contains an empty entry point.");
    invariant(Number.isSafeInteger(entry.mode) && entry.mode >= 0 && entry.mode <= 0o7777, "npm launcher contains an invalid mode.");
    if (path === "package/bin/dascode.mjs") {
      invariant((entry.mode & 0o111) !== 0, "npm launcher bin must be executable.");
    }
  }
}

const channelCookie = (channel) =>
  `dascode_web_channel=${channel}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`;

const expectedWebConfig = {
  version: 3,
  routes: [
    {
      src: "/__dascode/channel",
      has: [{ type: "query", key: "channel", value: "nightly" }],
      headers: { Location: "/", "Set-Cookie": channelCookie("nightly") },
      status: 302,
    },
    {
      src: "/__dascode/channel",
      headers: { Location: "/", "Set-Cookie": channelCookie("latest") },
      status: 302,
    },
    {
      src: "/(.*)",
      has: [
        { type: "host", value: "code.bclouder.dev" },
        { type: "cookie", key: "dascode_web_channel", value: "nightly" },
      ],
      dest: "https://nightly.code.bclouder.dev/$1",
    },
    {
      src: "/(.*)",
      has: [{ type: "host", value: "code.bclouder.dev" }],
      dest: "https://latest.code.bclouder.dev/$1",
    },
    { handle: "filesystem" },
    { src: "/(.*)", dest: "/index.html" },
  ],
};

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalJson(value[key])]),
  );
}

export function validateWebConfig(config) {
  invariant(
    JSON.stringify(canonicalJson(config)) === JSON.stringify(canonicalJson(expectedWebConfig)),
    "Vercel Build Output config must exactly match the reviewed channel-isolated routes.",
  );
}

export function validateWebReleaseMarker(marker, expected) {
  exactKeys(marker, ["schemaVersion", "channel", "version", "sourceSha"]);
  invariant(marker.schemaVersion === 1, "Web release marker schema mismatch.");
  invariant(marker.channel === expected.channel, "Web release marker channel mismatch.");
  invariant(marker.version === expected.version, "Web release marker version mismatch.");
  invariant(marker.sourceSha === expected.sourceSha, "Web release marker source SHA mismatch.");
}

async function validateWebArchive(path, expected) {
  const { stdout } = await execFileAsync("python3", [inspector, "web", path], inspectOptions);
  const inspected = JSON.parse(stdout);
  validateWebConfig(inspected.config);
  validateWebReleaseMarker(inspected.release, expected);
}

// Acquisition and GitHub publication always verify every payload. Smaller
// downloads must be bound to the exact checksum list from full acquisition.
export async function validateBundleDirectory(root, expected, { scope = "full", sumsSha256 } = {}) {
  invariant(["full", "inputs", "metadata"].includes(scope), "Unknown bundle scope.");
  const absoluteRoot = resolve(root);
  const actualFiles = listFiles(absoluteRoot);
  invariant(actualFiles.includes("release-manifest.json"), "Bundle has no release-manifest.json.");
  invariant(actualFiles.includes("SHA256SUMS"), "Bundle has no SHA256SUMS.");
  const manifest = validateManifest(
    JSON.parse(readFileSync(join(absoluteRoot, "release-manifest.json"), "utf8")),
    expected,
  );
  const sumsBytes = readFileSync(join(absoluteRoot, "SHA256SUMS"));
  if (scope !== "full" || sumsSha256 !== undefined) {
    invariant(createHash("sha256").update(sumsBytes).digest("hex") === sumsSha256, "Acquired SHA256SUMS digest mismatch.");
  }
  const sums = parseSha256Sums(sumsBytes.toString("utf8"));
  const payloads = manifest.files.filter((file) =>
    scope === "full" || (scope === "inputs" && ["npm-package", "web-prebuilt"].includes(file.role)),
  );
  const expectedFiles = ["SHA256SUMS", "release-manifest.json", ...payloads.map((file) => file.path)].sort();
  invariant(JSON.stringify(actualFiles) === JSON.stringify(expectedFiles), "Bundle contains missing or unlisted files.");
  invariant(sums.size === manifest.files.length + 1, "SHA256SUMS file count mismatch.");
  invariant(sums.get("release-manifest.json") === await sha256File(join(absoluteRoot, "release-manifest.json")), "Manifest checksum mismatch.");
  for (const file of manifest.files) {
    invariant(sums.get(file.path) === file.sha256, `SHA256SUMS disagrees for ${file.path}.`);
  }
  if (scope === "metadata") return manifest;

  async function verifyPayload(file) {
    const absolute = resolve(absoluteRoot, file.path);
    invariant(absolute.startsWith(`${absoluteRoot}${sep}`), `Bundle path escapes root: ${file.path}.`);
    const stat = lstatSync(absolute);
    invariant(stat.size === file.size, `File size mismatch for ${file.path}.`);
    const digests = await fileDigests(absolute, file.sha512 !== undefined);
    invariant(digests.sha256 === file.sha256, `File hash mismatch for ${file.path}.`);
    invariant(digests.sha512 === file.sha512, `File SHA-512 mismatch for ${file.path}.`);
  }
  // Only inspect a tarball after checking its own bytes. Web decompression
  // can run on a second core while the controller hashes the native files.
  const webFile = payloads.find((file) => file.role === "web-prebuilt");
  async function verifyWeb() {
    await verifyPayload(webFile);
    await validateWebArchive(join(absoluteRoot, webFile.path), expected);
  }
  async function verifyRemaining() {
    for (const file of payloads) {
      if (file !== webFile) await verifyPayload(file);
    }
    const npmFile = payloads.find((file) => file.role === "npm-package");
    validateNpmArchive(join(absoluteRoot, npmFile.path), expected.version, expected.desktopTargets);
  }
  await Promise.all([verifyWeb(), verifyRemaining()]);
  if (scope === "full") {
    const updaterFile = manifest.files.find((file) => file.role === "desktop-updater-manifest");
    validateWindowsUpdaterMetadata(readFileSync(join(absoluteRoot, updaterFile.path), "utf8"), manifest, absoluteRoot);
  }
  return manifest;
}

export function filesForRoles(manifest, selectedRoles) {
  const selected = new Set(selectedRoles);
  return manifest.files.filter((file) => selected.has(file.role)).map((file) => file.path);
}
