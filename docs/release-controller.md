# Protected release controller

`B-DasApp/DasCode-Releases` is the public, protected trust anchor for Stable and Nightly.
The private source repository builds without publication credentials. This repository verifies the
exact GitHub run and every byte before npm, GitHub Releases, or Vercel receives credentials.

The workflow dispatches only from protected public `main` after the repository and environment
controls below are configured.

Phase 1 is manual for both channels. Rebinding npm's sole trusted publisher moves Stable and
Nightly together, but this controller does not yet mirror the private Stable tag trigger
or daily Nightly schedule. Freeze those legacy publication triggers at cutover and manually dispatch
the equivalent public request. If automatic cadence is required, design a protected public poller or
bridge before cutover; do not restore a credential to unprotected private workflow YAML.

## Trust boundaries

- Workflow-execution protection limits manual dispatch to the trusted maintainer, while both
  credential-bearing environments admit only exact protected `main` in repository ID `1320700776`.
- `source-reader` is the only job that can mint the GitHub App token. It checks private repository ID
  `1178338180`, fixed workflow ID `244380781`, fixed caller path `.github/workflows/release.yml`, the
  pinned worker-control ref/SHA, local reusable implementation path/SHA, separate source ref/SHA,
  run title, first attempt, conclusion, final artifact identity, and REST artifact digest. It never
  retrieves private logs.
- `release-approval` is the single human gate. Its job holds no credential and runs after the
  bundle is verified and the npm package canonicalized, so the reviewer reads the run summary ("what
  approval will publish": version, source SHA, every file with its SHA-256) and approves exactly
  those bytes. `source-reader` and `production` keep their exact-main branch restriction and their
  secrets but have no required reviewer; every credentialed job `needs` the approval, and reruns of
  failed publication jobs reuse it.
- After approval, `production` publishes the immutable GitHub release first. The npm publisher and
  static web staging job can then run together. Only the promotion job assigns public aliases,
  and it requires success from both jobs. Only the npm publisher receives OIDC authority.
  Stable is Windows x64 only. Nightly defaults to Windows x64 only; its maintainer may explicitly
  select `windows-macos` to add one unsigned, manual-install macOS arm64 DMG. A macOS-only channel
  release is intentionally unsupported because it could replace the latest Nightly prerelease while
  omitting the Windows updater manifest.
  A credential-free job turns the verified npm payload into a frozen canonical artifact and passes
  its SHA-512 separately. The OIDC job verifies that identity. GitHub repeats full bundle
  validation, and Vercel revalidates the npm and web archives against the same pinned checksums.
- The controller never checks out or executes private source. It safely extracts and canonically
  repacks the validated npm payload with lifecycle scripts/config forbidden and `--ignore-scripts`.
  Vercel receives only static Build Output;
  functions, middleware, source maps, environment files, and private project metadata are rejected.

The environment deployment-branch policies are essential. A workflow file selected from an
unprotected branch can contain different YAML even when this checked-in version would reject it.
Both secret-bearing environments must independently allow **only protected `main`**.

## Required GitHub setup

Before merging this workflow to public `main`:

1. Protect `main`. Require a pull request and the `Controller validation / Validate protected
   controller` check; enforce the rule for administrators and block force pushes and deletions.
   While `@valascus` is the only write-capable actor, require zero approvals: a PR author cannot
   approve their own change, so mandatory code-owner approval would deadlock maintenance. CODEOWNERS
   still covers every file. Enable one code-owner approval after adding a second trusted writer.
   Add an active tag ruleset for all tags that restricts creation, updates, and deletions. Give only
   the release-publisher GitHub App an always-bypass. The controller atomically creates each exact
   release tag; a pre-created wrong tag fails closed.
2. Configure Actions to allow only actions pinned to full commit SHAs. Set the default workflow token
   to read-only. No job grants the built-in workflow token write access. Repository write access is
   already required to invoke `workflow_dispatch`; if the organization exposes workflow-execution
   protection, additionally restrict manual runs to the trusted maintainer/admin actor as
   defense-in-depth.
3. Enable immutable releases after confirming the existing feed is compatible. The controller also
   refuses to overwrite any published asset and verifies every REST asset digest before publishing a
   draft.
4. Create the `release-approval` environment: exact-main branch restriction, one required reviewer,
   no secrets. Create the `source-reader` environment with the same branch restriction and no
   required reviewer, and add:
   - secret `SOURCE_READER_APP_ID`
   - secret `SOURCE_READER_PRIVATE_KEY`
5. Install that GitHub App only on private `B-DasApp/DasCode`, with **Actions: read/write** and
   **Contents: read**. It needs no administration, issues, pull requests, environments, packages, or
   release-repository access.
6. Create the `production` environment with the same exact-main restriction and no required
   reviewer (the approval gate precedes it).
   Add `VERCEL_TOKEN`, `VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID`. The token must have access to that
   exact linked project; do not add a CLI scope override.
7. Create a second GitHub App installed only on public `B-DasApp/DasCode-Releases`, with
   **Contents: read/write** and no other writable repository permission. Add its
   `RELEASE_PUBLISHER_APP_ID` and `RELEASE_PUBLISHER_PRIVATE_KEY` to `production`, then select this App
   as the sole all-tags ruleset bypass actor.

The following public client-build values must be environment or repository variables available to
`source-reader`:

- `DASCODE_RELAY_URL`
- `CLERK_PUBLISHABLE_KEY`
- `CLERK_JWT_TEMPLATE`
- `CLERK_CLI_OAUTH_CLIENT_ID`
- `T3CODE_POSTHOG_KEY`
- `T3CODE_POSTHOG_HOST`
- `T3CODE_RELAY_CLIENT_OTLP_TRACES_URL`
- `T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET`
- `T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN`

These values are embedded in downloadable clients and must not be privileged credentials. If any
value must remain secret, do not pass it as a workflow-dispatch input; redesign the client protocol.
Hosted domains are fixed to `code.bclouder.dev`, `latest.code.bclouder.dev`, and
`nightly.code.bclouder.dev` to prevent a reviewed channel from being
published onto another channel's origin.

## npm trusted publisher

Configure the sole trusted publisher for `@das-org/dascode` as:

- owner: `B-DasApp`
- repository: `DasCode-Releases`
- workflow filename: `release.yml`
- environment: `production`
- allowed action: `npm publish`

The worker rewrites the packed npm metadata to repository URL
`git+https://github.com/B-DasApp/DasCode-Releases.git`, which npm requires to match this publisher.
The controller rejects `repository.directory`, `scripts`, registry-bearing `publishConfig`, and
archived `.npmrc`; the sole allowed publish setting is exact public access.
It also requires the packed Windows resource monitor in every channel and adds the Darwin arm64
resource monitor only when `windows-macos` is selected, then rechecks that exact inventory after
canonical repacking.
The controller uses npm `11.16.0`, bundled with pinned Node `24.18.0`, both to canonicalize and to
publish. Vercel `59.1.3` is installed from the committed integrity lockfile with lifecycle scripts
disabled, and its compatible `tar` dependency is overridden to patched `7.5.22`. Its upstream package
currently reports advisories predominantly in dormant framework/build adapters, plus advisories in
the CLI's pinned HTTP client for which Vercel exposes no compatible patched release. The controller
never runs `vercel build`, rejects functions and source configuration, gives the CLI only a
controller-validated Build Output v3 static tree, and permits its network client to address only the
fixed Vercel HTTPS service. Canonical npm
bytes cross into the production job only as a frozen artifact plus an
independently supplied SHA-512. That job verifies the digest before publishing with OIDC provenance
and no npm token. A candidate must move its channel dist-tag forward; a retry succeeds only if the
registry's SHA-512 integrity and channel dist-tag already match exactly.

## Landing and first dispatch

GitHub only accepts `workflow_dispatch` for a workflow path that exists on the repository's default
branch, while the branch selected in the UI determines the workflow SHA. Therefore:

1. Push the reviewed private worker commit and create
   `refs/heads/dascode/release-worker-controller` at that exact SHA. The public controller hardcodes
   both values and refuses a moved ref. The selected Nightly/Stable source ref is separate and
   cannot choose the executing workflow YAML.
2. Configure public branch/environment protections, then merge this controller as
   `.github/workflows/release.yml` to public `main`. A feature-branch copy is not releasable.
3. Confirm the npm trusted-publisher binding and all Vercel domains/TLS.
4. Select public `main` in **Run workflow**, choose the channel and desktop targets, enter the
   comma-separated runtime targets, then enter the full
   private ref and its full lowercase commit SHA, then review the `release-approval` deployment
   once the verified bundle summary is shown.

Before the approval gate, `check-relay` (environment `source-reader`, read-only App token) finds the
newest commit that touches `infra/relay` in the source commit and requires a successful
`deploy-relay.yml` run on `dascode/main` whose head is that commit or a descendant. A failed,
rolled-back or still-running relay deploy fails the release before anything is public; deploy the
relay (which applies its migrations first), then rerun only the failed jobs. A source commit with no
relay change passes immediately.

After promotion the `verify-publication` job (no environment, no secret) re-reads the public
release and all hosted markers concurrently. Only GitHub receives the read-only workflow token.
The release must be published, immutable and the right prerelease kind. Its asset list, sizes and
REST digests must equal the verified bundle and `SHA256SUMS`. The hosted domain (plus
`code.bclouder.dev` for Stable) must serve the exact release identity. The final
`summary` job writes a stage table and, when a stage failed or was cancelled and the optional
repository secret `RELEASE_ALERT_WEBHOOK` is set, posts one line with the stage name and run URL to
it (Discord and Slack-compatible).

Allowed sources are deliberately channel-bound:

- Stable: exact `refs/tags/vX.Y.Z`; that tag supplies the version.
- Nightly: exact `refs/heads/dascode/main`.

Nightly uses the next patch after the latest published Stable GitHub Release, UTC date, and
controller run number. The request ID binds the controller run/attempt, channel, and source SHA. Rerunning a
private worker attempt is rejected. For a transient publication failure, rerun only the failed jobs
in the same controller run so they reuse the verified bundle identity. The authorization job refuses
workflow run attempts after attempt 1; do not use **Re-run all jobs**.

The `windows` target is the default for Nightly and publishes no macOS artifacts. The optional
`windows-macos` target adds exactly one native arm64 DMG. It is unsigned and unnotarized, with no Mac
ZIP, blockmap, or updater manifest, so macOS auto-update is not advertised. Stable accepts only
`windows`.

Runtime archives are selected independently with `runtime_targets`. The default is
`linux-x64,win32-x64`; supported values are `darwin-arm64`, `linux-x64`, `linux-arm64`,
`win32-x64`, and `win32-arm64`. Input order is normalized and duplicates or unsupported targets are
rejected. A Windows desktop release must include `linux-x64` for its embedded WSL runtime.

Example after setup (do not run during installation):

```sh
gh workflow run release.yml \
  --repo B-DasApp/DasCode-Releases \
  --ref main \
  -f channel=nightly \
  -f desktop_targets=windows \
  -f runtime_targets=linux-x64,win32-x64 \
  -f source_ref=refs/heads/dascode/main \
  -f source_sha=<full-lowercase-commit-sha>
```

The controller verifies the raw Vercel deployment's exact `__dascode/release.json` identity before
moving any alias. Generated deployment URLs may be covered by Vercel Deployment Protection, so this
first check verifies the deployment's exact team/project ownership through Vercel's API, reuses or
creates an automation protection-bypass secret, and keeps that secret only in the verifier process.
This avoids requiring the release service token to resolve a human Vercel user. Alias verification
deliberately uses ordinary unauthenticated HTTPS: a release cannot succeed if a user would encounter
the protection wall. For Stable, the controller attaches
`latest.code.bclouder.dev` and the router `code.bclouder.dev`; Nightly updates only its direct
origin. Every alias must serve the same exact identity over valid HTTPS before the job
succeeds.

The linked Vercel project uses the monorepo root `apps/web`. For a prebuilt deployment Vercel still
validates that configured directory, so the controller creates only an empty compatibility path at
that location. The validated Build Output remains at repository-root `.vercel/output`, and only that
static tree is uploaded. The exact org/project link supplies authority without a `--scope` user
lookup. Alias assignment uses Vercel's team-scoped REST API only after reloading the generated
deployment and proving its exact hostname, deployment ID, owner, project, production target, and
ready state. The controller then confirms that the requested channel domain is a non-redirect alias
on that deployment before making the final HTTPS identity check.

## Worker performance and publication verification

The worker-control pin selects the implementation, independently of the application source SHA.
Updating `.github/workflows/release-worker.yml` on `dascode/main` alone does not change releases.
Promote the reviewed worker to the control ref and update `WORKER_CONTROL_SHA` together while
release dispatch is paused; resume only after the protected controller validation passes.

The worker pin determines test scheduling. After the scheduling upgrade, package tests,
three web shards and fourteen server shards can start alongside the shared client build after
preflight. The worker can reuse verified full test results from the exact release tree.
Windows packaging still waits for the Linux x64 WSL archive. Assembly requires verified test
coverage and successful builds of every selected archive.

Dispatch checks repository, source commit, workflow and pinned control commit in parallel. Every
identity must match before the single dispatch request. The controller polls the exact run every
five seconds, including while its title settles, and reads the larger job listing every 15 seconds
after identity verification. Each optional job listing has a five-second timeout. When any job
concludes with anything other than success, skipped or neutral, the wait step fails with the job and step name (the run-level
conclusion remains authoritative; job data is only an early signal and is ignored when the listing
is unavailable). A final acquisition step then cancels exactly the dispatched worker run with a
fresh Actions-write token after re-verifying its identity. That step also runs when the controller
run itself fails or is cancelled. Worker logs are never retrieved. The acquisition job waits at
most two 45-minute phases and has a 110-minute limit.

Acquisition validates the complete private ZIP and pins the SHA-256 of `SHA256SUMS` in a job
output. It uploads three disjoint, uncompressed Actions artifacts for 30 days. Each download
selects exact artifact IDs from acquisition. For recovery, keep all three artifacts from that run.

| Artifact contents | Consumers |
| --- | --- |
| Manifest and checksums | npm preparation, GitHub, web staging, final verification |
| npm and web archives | npm preparation, GitHub, web staging |
| Desktop files and CLI archives | GitHub only |

With the [December 30 release manifest](https://github.com/B-DasApp/DasCode-Releases/releases/download/v0.0.37-nightly.20261230.151/release-manifest.json),
the four jobs previously downloaded 5.85 GB of payloads. One full download and two npm/web
downloads would transfer 1.63 GB, saving 72% before archive overhead and metadata.

Every consumer above verifies the pinned checksum list, the complete manifest identity and every
manifest digest entry. It rejects missing or extra files in its download and checks every
downloaded payload's size and hashes. The installer streams through SHA-256 and SHA-512 in one
pass. After the web archive passes its own digest check, static inspection can overlap the other
file checks. The GitHub publisher repeats the full archive and updater checks and compares its
repacked npm bytes with the frozen digest before minting the release token. It hashes local assets
while listing releases and streams up to three missing assets concurrently within each [upload stage](artifact-contract.md).
If a write fails, queued uploads stop and in-flight writes settle. On rerun, already uploaded files
must match by name, state, size and digest. A partial or mismatched asset blocks the release.
The publisher lists and checks the entire draft again before making it public.

The publisher checks immutability immediately, then at 1, 3 and 5 seconds and every five
seconds thereafter. The last read remains 55 seconds into the retry schedule.

### Web staging and recovery

The 15-minute end-to-end target depends on worker time, approval latency and npm propagation.
After GitHub publication, `stage-web` overlaps the npm job. It installs the locked Vercel tools,
safely extracts the verified static archive and reproduces the canonical npm package in parallel.
All three must finish successfully. Before receiving Vercel credentials the job compares the
repacked SHA-512 to the frozen digest and rejects a newer npm tag or conflicting version integrity.
The version and tag may still be propagating independently at this point.

Staging uses `--prebuilt --prod --skip-domain`. It checks the generated deployment's ownership,
ready state and exact HTTPS marker, then passes its URL, deployment ID and reviewed channel
domain to promotion. These outputs contain no token or protection bypass. The generated URL
may be reachable subject to project protection. Staging never assigns a public channel domain.

`publish-web` requires both successful staging and complete npm registry verification. It
rechecks the staged ID, team, project, target, hostname and protected marker. Immediately before
each alias write, it independently requires the public npm version's integrity to match the frozen
SHA-512 and the channel tag to point to this version. The alias API reloads and checks the same
deployment ID. Stable verifies its direct channel over unauthenticated HTTPS before updating the
router. Only deployment, protected verification and alias writes receive Vercel credentials.

A failed npm job can leave an unaliased deployment. Rerun only failed jobs in the original run.
A reused stage must pass the same promotion checks. A newer tag, missing deployment, changed ID
or wrong marker blocks promotion. Never point a domain at a staging URL by hand.

### Retry limits

Controller GitHub API reads (worker polling, artifact listing, release and tag reads) retry network
errors, timeouts and HTTP 429/5xx three times with 1, 3 and 9 second backoff. Writes are never
retried. A freshly created release tag is re-read up to six times before the strict tag check runs.
Artifact transfer retries up to three times and requests a fresh signed download URL each time; the
REST digest comparison is final and is never retried.

npm verification reads only the exact version's metadata and the channel dist-tags. Both requests
are unauthenticated, cache-revalidated GETs. The verifier reports attempt counts, elapsed time, and
whether the version, tag, or registry request is pending. After publication, a pending registry
snapshot gets early follow-ups after one and two seconds, then five-second intervals. Transient
request failures retain a five-second minimum delay and respect longer `Retry-After` values
within the deadline. Integrity mismatch, invalid metadata, or a newer channel tag fails closed.
Success requires the frozen tarball's exact integrity and the exact requested tag.

The post-publication verification window is 15 minutes, and the npm publication job allows 20
minutes to include setup and publishing. These are limits, not fixed waits: verification returns
as soon as the required registry state is visible. A slow registry update does not justify
skipping verification or republishing the package. Retry only the failed publication jobs using
the original immutable artifacts when recovering an interrupted release.

To diagnose a long wait, compare the first pending attempt with the registry package document's
`time[version]` and the successful attempt. In the [December 30 nightly](https://github.com/B-DasApp/DasCode-Releases/actions/runs/52815908373/job/163508224190),
verification began at 19:16:43 UTC. The [registry](https://registry.npmjs.org/@das-org%2Fdascode)
timestamps `0.0.37-nightly.20261230.151` at 19:19:19 UTC, and the verifier succeeded at 19:19:24.
Faster polling can trim detection time once a version appears. It cannot remove the preceding
registry delay.
