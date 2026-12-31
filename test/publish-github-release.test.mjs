import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { releaseAssetGroups } from "../scripts/lib/release-contract.mjs";
import { publishGithubRelease, uploadMissingAssets } from "../scripts/publish-github-release.mjs";

const groups = releaseAssetGroups("", {
  files: [
    { role: "desktop-updater-manifest", path: "desktop/nightly.yml" },
    { role: "desktop-blockmap", path: "desktop/setup.exe.blockmap" },
    { role: "desktop-installer", path: "desktop/setup.exe" },
    { role: "desktop-macos-dmg", path: "desktop/preview.dmg" },
    ...["a", "b", "c", "d"].map((path) => ({ role: "cli-archive", path })),
    { role: "npm-package", path: "npm/launcher.tgz" },
    { role: "web-prebuilt", path: "web/vercel-prebuilt.tgz" },
  ],
});

test("bounds draft uploads, skips existing assets and completes each stage before the next", async () => {
  const started = [];
  const finished = new Set();
  const existing = new Set(["preview.dmg"]);
  const slow = Promise.withResolvers();
  let active = 0;
  let peak = 0;
  await uploadMissingAssets(groups, existing, async (path) => {
    started.push(path);
    peak = Math.max(peak, ++active);
    if (path === "a") await slow.promise;
    if (path === "desktop/setup.exe") slow.resolve();
    if (path.endsWith(".blockmap")) assert.equal(finished.size, 5);
    if (path === "SHA256SUMS" || path === "release-manifest.json") {
      assert.ok(finished.has("desktop/setup.exe.blockmap"));
    }
    if (path.endsWith(".yml")) assert.equal(finished.size, 8);
    await Promise.resolve();
    finished.add(path);
    active -= 1;
  });
  assert.equal(peak, 3);
  assert.deepEqual(started, [
    "a", "b", "c", "d", "desktop/setup.exe", "desktop/setup.exe.blockmap",
    "SHA256SUMS", "release-manifest.json", "desktop/nightly.yml",
  ]);
});

test("a failed write stops the queue, drains in-flight writes and never retries or advances", async () => {
  const started = [];
  const finished = [];
  await assert.rejects(uploadMissingAssets(groups, new Set(), async (path) => {
    started.push(path);
    if (path === "b") throw new Error("ambiguous response");
    await Promise.resolve();
    await Promise.resolve();
    finished.push(path);
  }), /ambiguous response/);
  assert.deepEqual(started, ["a", "b", "c"]);
  assert.deepEqual(finished, ["a", "c"]);
});

test("the publisher reconciles an interrupted draft and never publishes a mismatched REST digest", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "draft-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const files = ["a", "b", "c", "d"].map((path) => ({ path, role: "cli-archive" }));
  writeFileSync(join(root, "release-manifest.json"), JSON.stringify({
    channel: "nightly", source: { sha: "a".repeat(40) }, files,
  }));
  for (const name of ["a", "b", "c", "d", "SHA256SUMS"]) writeFileSync(join(root, name), name);

  const fullName = "B-DasApp/DasCode-Releases";
  const tag = "v1.0.0-nightly.20261230.1";
  const target = "b".repeat(40);
  const publish = () => publishGithubRelease({
    root, token: "fixture", tag, target, prerelease: true, makeLatest: false,
  });
  const assets = [];
  const writes = [];
  let release;
  let interrupt = true;
  let corrupt = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, searchParams, hostname } = new URL(url);
    const route = pathname.slice(`/repos/${fullName}`.length);
    if (init.method) writes.push([init.method, searchParams.get("name") ?? route]);
    if (route === "") return Response.json({ id: 1320700776, full_name: fullName });
    if (route === `/git/ref/tags/${tag}`) {
      return Response.json({ ref: `refs/tags/${tag}`, object: { type: "commit", sha: target } });
    }
    if (route === "/releases" && init.method === "POST") {
      release = {
        ...JSON.parse(init.body),
        id: 42, upload_url: `https://uploads.github.com/repos/${fullName}/releases/42/assets{?name,label}`,
      };
      return Response.json(release, { status: 201 });
    }
    if (route === "/releases") return Response.json(release ? [release] : []);
    if (hostname === "uploads.github.com") {
      const name = searchParams.get("name");
      const hash = createHash("sha256");
      for await (const chunk of init.body) hash.update(chunk);
      const asset = {
        name, state: "uploaded", digest: `sha256:${hash.digest("hex")}`, size: Number(init.headers["Content-Length"]),
      };
      assets.push(asset);
      if (interrupt && name === "a") return new Response(null, { status: 503 });
      return Response.json(asset, { status: 201 });
    }
    if (route === "/releases/42/assets") {
      const listing = structuredClone(assets);
      if (corrupt && listing.length === 6) listing[0].digest = "wrong";
      return Response.json(listing);
    }
    if (route === "/releases/42") {
      if (init.method === "PATCH") release = { ...release, draft: false, immutable: true };
      return Response.json(release);
    }
    return new Response(null, { status: 400 });
  });
  await assert.rejects(publish(), /HTTP 503/);
  assert.equal(release.draft, true);
  assert.equal(writes.filter(([, name]) => name === "a").length, 1);
  interrupt = false;
  corrupt = true;
  await assert.rejects(publish(), /Uploaded asset digest mismatch/);
  assert.equal(release.draft, true);
  assert.equal(assets.length, 6);
  assert.equal(new Set(assets.map((asset) => asset.name)).size, 6);
  await assert.rejects(publish(), /cannot be overwritten/);
  corrupt = false;
  await publish();
  assert.equal(release.immutable, true);
  await publish();
  assert.equal(writes.length, 8);
  assert.deepEqual(writes.at(-1), ["PATCH", "/releases/42"]);
});
