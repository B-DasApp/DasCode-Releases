#!/usr/bin/env python3
"""Small dependency-light policy check for the release controller workflow."""

from __future__ import annotations

import json
import re
from pathlib import Path

WORKFLOW = Path(".github/workflows/release.yml")
CI_WORKFLOW = Path(".github/workflows/ci.yml")
SHA_PIN = re.compile(r"^\s*(?:- )?uses:\s*[^\s]+@[0-9a-f]{40}(?:\s*#.*)?$")


def main() -> None:
    text = WORKFLOW.read_text(encoding="utf-8")
    ci_text = CI_WORKFLOW.read_text(encoding="utf-8")
    worker_text = Path("scripts/worker-client.mjs").read_text(encoding="utf-8")
    request_text = Path("scripts/validate-request.mjs").read_text(encoding="utf-8")
    publisher_text = Path("scripts/publish-github-release.mjs").read_text(encoding="utf-8")
    contract_text = Path("scripts/lib/release-contract.mjs").read_text(encoding="utf-8")
    if "\t" in text or not text.startswith("name:"):
        raise SystemExit("workflow must use a conventional dependency-free YAML form")
    if any("blacksmith-" in workflow for workflow in (text, ci_text)):
        raise SystemExit("public controller workflows must use free GitHub-hosted runners")
    uses_lines = [line for line in text.splitlines() if re.match(r"^\s*(?:- )?uses:", line)]
    if not uses_lines or any(not SHA_PIN.match(line) for line in uses_lines):
        raise SystemExit("every action must be pinned to a full immutable SHA")
    required = (
        "environment: source-reader",
        "environment: production",
        "environment: release-approval",
        "retention-days: 30",
        '--controller-workflow-ref "$GITHUB_WORKFLOW_REF"',
        "npm ci --ignore-scripts --no-audit",
        'mkdir -p "$deploy_root/apps/web"',
        "node scripts/verify-vercel-deployment.mjs",
        "node scripts/assign-vercel-alias.mjs",
        '--verification-key "${RELEASE_SOURCE_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"',
        '--origin "https://$CHANNEL_DOMAIN"',
    )
    for marker in required:
        if marker not in text:
            raise SystemExit(f"workflow is missing policy marker: {marker}")
    for marker in ('operation: "build-bundle"', "return_run_details: true"):
        if marker not in worker_text:
            raise SystemExit(f"worker client is missing policy marker: {marker}")
    if "worker_ref: WORKER_CONTROL_REF" in worker_text:
        raise SystemExit("worker dispatch must stay within GitHub's 25-input limit")
    for marker in (
        'ref !== "refs/heads/main"',
        'refProtected !== "true"',
        "expectedWorkflowRef",
        "desktop_targets: request.desktopTargets",
        "runtime_targets: request.runtimeTargets",
    ):
        if marker not in request_text:
            raise SystemExit(f"request validator is missing policy marker: {marker}")

    def workflow_job(name: str) -> str:
        return re.split(r"^  [a-z-]+:$", text.split(f"  {name}:\n", 1)[1], maxsplit=1, flags=re.M)[0]

    acquire = workflow_job("acquire")
    prepare_npm = workflow_job("prepare-npm")
    check_relay = workflow_job("check-relay")
    approve = workflow_job("approve")
    publish_npm = workflow_job("publish-npm")
    publish_github = workflow_job("publish-github")
    stage_web = workflow_job("stage-web")
    publish_web = workflow_job("publish-web")
    verify_publication = workflow_job("verify-publication")
    summary = workflow_job("summary")
    if "--scope" in acquire or "sums_sha256: ${{ steps.bundle.outputs.sums_sha256 }}" not in acquire:
        raise SystemExit("acquisition must verify all payloads and freeze the checksum list")
    if '--sums-sha256 "${{ needs.acquire.outputs.sums_sha256 }}"' not in prepare_npm:
        raise SystemExit("downloads must use the acquisition checksum pin")
    for job, scope, parts in (
        (prepare_npm, "inputs", ["metadata", "inputs"]),
        (publish_github, "full", ["metadata", "inputs", "native"]),
        (stage_web, "inputs", ["metadata", "inputs"]),
        (verify_publication, "metadata", ["metadata"]),
    ):
        ids = ",".join("${{ needs.acquire.outputs." + part + "_id }}" for part in parts)
        if f"artifact-ids: {ids}\n" not in job or f"BUNDLE_SCOPE: {scope}\n" not in job:
            raise SystemExit(f"release downloads must match their verified scope: {scope}")
        if job != prepare_npm and "run: *validate-download" not in job:
            raise SystemExit("all publication downloads must run the shared pinned validator")
    if not (stage_web.index("npm ci --ignore-scripts --no-audit &") <
            stage_web.index("scripts/safe-extract-tar.py") <
            stage_web.index("scripts/prepare-npm-publication.mjs") <
            stage_web.index('wait "$tools_pid"') <
            stage_web.index('wait "$extract_pid"') <
            stage_web.index('exit "$status"') <
            stage_web.index("verify-npm-publication.mjs --phase stage") <
            stage_web.index("secrets.VERCEL_TOKEN")):
        raise SystemExit("web staging requires completed preparation and a channel conflict check")
    if "needs: [authorize, acquire, prepare-npm, approve, publish-github]" not in stage_web:
        raise SystemExit("web staging must wait for approval and GitHub publication")
    for web_job in (stage_web, publish_web):
        for marker in ("environment: production", "id-token: none", "needs.approve.result == 'success'",
                       "needs.publish-github.result == 'success'", '--sha512 "${{ needs.prepare-npm.outputs.sha512 }}"'):
            if marker not in web_job:
                raise SystemExit(f"missing web publication gate: {marker}")
    if ("--prebuilt --prod --skip-domain" not in stage_web or "assign-vercel-alias" in stage_web
            or "deployment_id: ${{ steps.stage.outputs.deployment_id }}" not in stage_web
            or "deployment_url: ${{ steps.stage.outputs.deployment_url }}" not in stage_web):
        raise SystemExit("staging must produce an unaliased, identity-verified deployment")
    if ("needs: [authorize, acquire, prepare-npm, approve, publish-github, publish-npm, stage-web]" not in publish_web
            or "needs.publish-npm.result == 'success'" not in publish_web
            or "needs.stage-web.result == 'success'" not in publish_web
            or "vercel deploy" in publish_web or "stage-web" not in summary):
        raise SystemExit("web promotion must wait for successful staging and both public distributions")
    if not (publish_web.index("verify-vercel-deployment.mjs") <
            publish_web.index("&verify-channel node scripts/verify-npm-publication.mjs --phase after") <
            publish_web.index("assign-vercel-alias.mjs") <
            publish_web.index('--origin "https://$CHANNEL_DOMAIN"') <
            publish_web.index("run: *verify-channel") <
            publish_web.rindex("assign-vercel-alias.mjs") <
            publish_web.index('--origin "https://code.bclouder.dev"')):
        raise SystemExit("check npm ownership immediately before each alias and verify both public markers")
    if publish_web.count('--deployment-id "$DEPLOYMENT_ID"') != 3 or publish_web.count("assign-vercel-alias.mjs") != 2:
        raise SystemExit("reverification and each alias assignment must pin the staged deployment ID")
    if "needs.publish-web.result == 'success'" not in verify_publication:
        raise SystemExit("final verification must follow successful promotion")
    if "environment: source-reader" not in check_relay or "permission-actions: read" not in check_relay or "permission-actions: write" in check_relay:
        raise SystemExit("the relay readiness check must use the read-only source-reader token")
    if "needs.check-relay.result == 'success'" not in approve:
        raise SystemExit("approval must wait for the relay readiness check")
    if "environment: release-approval" not in approve or "secrets." in approve or "contents: none" not in approve:
        raise SystemExit("the human approval job must use the release-approval environment and hold no credentials")
    for name, job in (("verify-publication", verify_publication), ("summary", summary)):
        if "environment:" in job or "id-token: write" in job:
            raise SystemExit(f"{name} must run outside every environment and without OIDC authority")
    if "secrets." in verify_publication or "secrets.RELEASE_ALERT_WEBHOOK" not in summary:
        raise SystemExit("only the summary job may read the optional alert webhook secret")
    if summary.count("secrets.") != 1:
        raise SystemExit("the summary job must read no secret except the alert webhook")
    if "needs: [authorize, acquire, prepare-npm, approve, publish-github]" not in publish_npm:
        raise SystemExit("npm launcher publication must wait for native GitHub assets")
    if "needs: [authorize, acquire, prepare-npm, approve]" not in publish_github or "needs.publish-npm" in publish_github:
        raise SystemExit("GitHub runtime publication must precede npm")
    if "id-token: none" not in prepare_npm or "environment: production" in prepare_npm:
        raise SystemExit("npm canonicalization must remain outside the production/OIDC boundary")
    if "id-token: write" not in publish_npm or "environment: production" not in publish_npm:
        raise SystemExit("only the frozen npm publication job may receive npm OIDC authority")
    if "timeout-minutes: 20" not in publish_npm:
        raise SystemExit("npm publication must leave room for its bounded registry verification")
    if "runs-on: ubuntu-24.04" not in publish_npm or "blacksmith-" in publish_npm:
        raise SystemExit("npm trusted publishing must remain on a GitHub-hosted runner")
    for forbidden in ("validate-bundle.mjs", "prepare-npm-publication.mjs", "npm ci"):
        if forbidden in publish_npm:
            raise SystemExit(f"OIDC publication job contains forbidden preparation step: {forbidden}")
    for forbidden in ("VERCEL_TEAM_SLUG", "--scope", "vercel alias", "vercel curl"):
        if forbidden in stage_web or forbidden in publish_web:
            raise SystemExit(f"Vercel publication must use the exact linked org/project without {forbidden}")
    marker_text = Path("scripts/verify-hosted-marker.mjs").read_text(encoding="utf-8")
    if "scripts/verify-hosted-marker.mjs" not in publish_web or "Authorization" in marker_text:
        raise SystemExit("Vercel publication must retain an unauthenticated public-alias HTTPS check")
    if "timeout-minutes: 45" not in publish_github:
        raise SystemExit("GitHub desktop publication must retain its bounded release timeout")
    if "target_commitish" in publisher_text:
        raise SystemExit("GitHub release metadata must not replace exact Git ref verification")
    for marker in (
        "desktop-macos-dmg",
        'invariant(manifest.schemaVersion === 5',
        '"cli-archive"',
        'const includesMacos = manifest.release.desktopTargets === "windows-macos";',
        "const expectedFileCount = 5 + expectedRuntimeTargets.length + Number(includesMacos);",
        'roleCounts.get("cli-archive") ?? 0) === expectedRuntimeTargets.length',
        '"runtimeTargets"',
        "normalizeRuntimeTargets",
        '"darwin-arm64"',
        '"linux-x64"',
        '"linux-arm64"',
        '"win32-x64"',
        '"win32-arm64"',
        '["desktop-macos-dmg", includesMacos ? 1 : 0]',
        'desktop/DasCode-${manifest.release.version}-arm64.dmg',
        "package/bin/dascode.mjs",
        "package/dist/bin.mjs",
    ):
        if marker not in contract_text:
            raise SystemExit(f"release contract is missing Nightly macOS arm64 policy marker: {marker}")
    for forbidden in (
        "desktop-macos-zip",
        "desktop-macos-blockmap",
        "desktop-macos-updater-manifest",
        "validateMacUpdaterMetadata",
        'desktop/DasCode-${manifest.release.version}-x64.dmg',
    ):
        if forbidden in contract_text:
            raise SystemExit(f"release contract must keep macOS payloads DMG-only: {forbidden}")
    for marker in ("const groups = releaseAssetGroups(root, manifest)", "await uploadMissingAssets(groups, existing,"):
        if marker not in publisher_text:
            raise SystemExit(f"GitHub publisher is missing deterministic asset-order policy: {marker}")
    if 'file.role === "cli-archive"' not in contract_text:
        raise SystemExit("release contract must publish verified CLI archives as GitHub assets")
    control_sha = re.search(r'WORKER_CONTROL_SHA = "([0-9a-f]{40})"', contract_text)
    if control_sha is None or len(set(control_sha.group(1))) == 1:
        raise SystemExit("private worker-control SHA must be an exact non-placeholder commit")

    codeowners = Path(".github/CODEOWNERS").read_text(encoding="utf-8").splitlines()
    if not codeowners or codeowners[0] != "* @valascus":
        raise SystemExit("all release-controller files must have an explicit code owner")

    package = json.loads(Path("package.json").read_text(encoding="utf-8"))
    cli = "@vercel/vc-native-linux-x64"
    if package.get("devDependencies") != {cli: "69.12.0"} or package.get("dependencies"):
        raise SystemExit("use only the pinned native Vercel CLI for the Ubuntu x64 runner")
    if f"./node_modules/{cli}/bin/vercel deploy" not in stage_web:
        raise SystemExit("stage web must use the locked native CLI")

    lock = json.loads(Path("package-lock.json").read_text(encoding="utf-8"))
    packages = lock["packages"]
    binary = packages[f"node_modules/{cli}"]
    if (lock["lockfileVersion"] != 3 or len(packages) != 2 or
            binary["version"] != package["devDependencies"][cli] or
            not binary["integrity"].startswith("sha512-")):
        raise SystemExit("lock only the exact native CLI with SHA-512 integrity")


if __name__ == "__main__":
    main()
