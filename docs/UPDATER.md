# Client-approved application updater

## Deployment status

**Installation remains disabled.** The updated application is deployed to the
production Ubuntu/PM2 host, but that deployment did not configure or enable its
updater. The host currently runs Node.js 20.20.2; the updater worker and publisher
tooling require Node.js 24+. No trusted baseline or operator config is installed.
The updater health endpoint returns HTTP 503 because the app was not built with a
verified 40-character `VYNMESH_BUILD_COMMIT`. Do not treat the application
deployment as updater platform validation.

Windows tests exercise signing, the publisher CLI, an independent worker process,
conflicts, failed builds/restarts, health failure and rollback. A disposable
**real Next.js instance** passed builds, trusted-baseline provisioning,
authenticated/password-confirmed approval, no-Git installation and failed-build
rollback. These are **not** certification of the updater on Ubuntu/PM2 or
validation of a live GitHub release download. Complete the checklist below before
recording updater validation evidence or enabling installation.

Settings → **About** shows the trusted recorded installed
release, commit, publication date, last verified release and added/changed/deleted
paths. Missing configuration/baseline, failed GitHub requests, checksum failures,
local conflicts, interrupted jobs and manual recovery are explicitly reported.
No super-admin role exists. **Workspace owners can approve updates by default.**
Admins can approve only after the host operator authorizes them with
`npm run updater:approver -- grant <email>` on the server (server shell access
and write access to `data/vynmesh.db` are the authorization). Grants are stored in
the app database's `update_approvers` table, so admins can be authorized before
the updater is configured; granting never enables installation. Every approver must also
confirm their current local password; OIDC-only accounts cannot approve.

## Trust and package format

The publisher creates `vynmesh-release.json`: a JSON envelope containing the
exact signed manifest string, its Ed25519 signature and base64 application files.
The signed manifest contains protocol/product, version, full Git commit,
publication date, per-file SHA-256 hashes, immutable-file hashes and an explicit
publisher statement confirming both data compatibility and safe rollback from
the listed installed commits. Assets are limited to 32 MiB (encoded).

The client pins the publisher's **public** key independently, not from a release
download. Hashes alone are not a trust anchor. An operator provisions the initial
baseline from the signed package corresponding exactly to an approved installed
checkout. The provisioning command verifies all owned files/guards and the
running build's identity; it never manufactures a baseline from local hashes.
Subsequent baselines advance only after successful installation and health checks.

Neither application verification nor installation uses Git. The initial app can
be provisioned from GitHub's source ZIP at the exact release commit, with `npm ci`
and an operator-approved configuration. A release package is an application
upgrade, not a complete dependency installer or replacement for first-time setup.

Only application code under `src/app`, `src/lib`, `src/types` and supported static
assets under `public` can be installed. Dotfiles, data, secrets and configuration
are not payloads. Dependencies/lockfiles, build configuration, scripts, migrations,
known database/bootstrap code and the updater/health/API engine are immutable
guards. Any added, changed or removed guard blocks the release. New database
schema code must be kept in guarded migration modules; publisher review is still
required because arbitrary application code cannot be proven data-compatible by
hash comparisons. Do not commit secrets anywhere, including application code.

Unsupported files under `src`/`public` (including JSON/configuration formats)
are immutable guards, not silently omitted application payloads.
Any deviation from the baseline in an owned application file or a guard is a
conflict, even if the next release does not change it. Additions cannot overwrite
unowned client files. Symlinks/junctions, non-regular files, unsafe paths and
case collisions are rejected. Unowned files outside the affected paths are left
alone. Configuration, SQLite, lake files, uploads and secrets are never copied,
replaced, migrated or rolled back by the updater.

## Publishing (not deploying)

1. Commit the reviewed application and updater bootstrap through your normal
   approval process. The publisher refuses a dirty checkout, including untracked files.
2. Generate an Ed25519 signing key offline; keep the private key out of the
   repository. Distribute/pin the public key independently.
3. Configure the GitHub `release-publisher` environment with required reviewers
   and its `RELEASE_SIGNING_KEY` secret. Reviewers must validate data compatibility
   and rollback safety, not merely approve a version label.
4. Create the reviewed version tag (`vX.Y.Z`) at the intended commit. Dispatch
   `.github/workflows/release.yml` with that existing tag, compatible installed
   commit SHAs, compatibility rationale and both confirmation checkboxes.
5. The workflow tests/builds, signs and publishes a GitHub release package with
   commit/date notes. It never connects to or deploys a client instance.

For offline packaging from a clean checkout, use Node **24+** and set
`RELEASE_VERSION`, `RELEASE_COMPATIBLE_FROM` (comma-separated full SHAs),
`RELEASE_COMPATIBILITY_STATEMENT`, `RELEASE_DATA_COMPATIBLE=true`,
`RELEASE_ROLLBACK_SAFE=true`, `RELEASE_SIGNING_KEY_FILE` and `RELEASE_OUTPUT`,
then run `npm run release:package`. The output must not already exist. The npm
package version is not the release version: changing `package.json`, including
its version, requires a manually approved dependency deployment.

## Operator setup

This updater targets a single local application instance, Node 24+, local
filesystem and a separately supervised worker. It is not a clustered/NFS updater.
Do not use it to bootstrap or self-update its immutable engine.

1. Manually install the reviewed updater/bootstrap and its dependencies, with
   installation still disabled. Do not run it on a production reference server
   merely to test it.
2. Create a private state directory and config **outside** the application root,
   owned by the service account (directory mode `0700`, config/state files `0600`).
   Resolve real, non-symlink paths. Do not put signing keys or secrets in releases.
   Both the web app and independent worker need access to this state.
3. Create the operator config, replacing all placeholders. Example for a
   disposable Ubuntu instance:

   ```json
   {
     "root": "/srv/vynmesh/app",
     "stateDir": "/srv/vynmesh/update-state",
     "repository": "vynops/VynMesh",
     "publicKey": "<independently pinned Ed25519 public key PEM>",
     "enabled": false,
     "approverUserIds": [],
     "commands": {
       "stop": ["/usr/bin/pm2", "stop", "vynmesh"],
       "build": ["/usr/bin/node", "node_modules/next/dist/bin/next", "build"],
       "start": ["/usr/bin/pm2", "restart", "vynmesh", "--update-env"]
     },
     "healthUrl": "http://127.0.0.1:3090/api/health",
     "appOrigin": "http://127.0.0.1:3090"
   }
   ```

   Commands are trusted operator argv, not web input, and never use a shell.
   Use actual executable paths. On Windows, use `node.exe` directly for Next
   builds, not `npm.cmd`. Stop must stop **all** app processes/writers; start must
   supervise the app and return. Neither command may stop the updater worker.
   Commands must not install dependencies, run migrations or alter client data.
   The health URL must address the application directly on loopback HTTP, not a
   proxy or the Settings page.
   Set `appOrigin` to the exact client-facing HTTPS origin in hosted deployments.
   Requests are compared with this pinned origin, not Next's internal request URL
   or untrusted forwarded headers; loopback HTTP is accepted only for local tests.
4. Set `VYNMESH_UPDATER_CONFIG` to the absolute config filename in both process
   environments. For private GitHub releases, set `VYNMESH_RELEASE_TOKEN` to a
   read-only contents token in the service environment, never in release files.
   Set `NEXT_TELEMETRY_DISABLED=1` where required by client policy.
5. For the initial approved release, build manually with
   `VYNMESH_BUILD_COMMIT=<full installed release SHA>` and start the app. The
   commit is embedded by Next's build-time configuration; `/api/health` checks
   SQLite and returns the running build's commit, not mutable disk metadata.
   Builds without an identity report health `503`, not a fake version.
6. With `enabled: false`, run:

   ```text
   npm run updater:baseline -- <installed-signed-package> --trust-installed-release
   ```

   An existing baseline cannot be overwritten. Keep the signed package and
   independent key verification evidence in your release records.
7. Run `node scripts/updater-worker.mjs` as a **separate** supervised service
   using the application account, not a Next request/background promise.
   `--once` processes one approved job for operator testing. Do not grant sudo
   or run this worker as root. The worker's immutable code must remain available
   across app stop/restart.
8. Complete the isolated real-platform tests, then obtain client/operator
   approval before adding `validation` and changing `enabled` to `true`:

   ```json
   {
     "validation": {
       "platform": "linux",
       "protocol": 1,
       "evidence": "<approved record of real-platform install/failure/rollback tests>"
     }
   }
   ```

   This is an operator attestation, not automated certification. Do not substitute
   the Windows fixture results for Ubuntu evidence. No such production config or
   validation attestation is supplied by this implementation.
9. Optionally authorize admins to approve updates (owners need nothing). Run on the
   server as the app user from the app directory (`VYNMESH_UPDATER_CONFIG` is
   optional; when set, its `root` is used). This works before steps 1–8:

   ```text
   npm run updater:approver -- list
   npm run updater:approver -- grant <admin email or user ID>
   npm run updater:approver -- revoke <admin email or user ID>
   ```

   `grant` accepts only unblocked admins and stores the grant in the
   `update_approvers` table of `data/vynmesh.db`. `revoke` removes it (and any
   legacy `approverUserIds` config entry). Each grant/revoke records an audit-log
   entry naming the OS user. Grants never enable installation.

## Installation lifecycle

Verification downloads GitHub's latest stable release through its fixed API,
verifies the pinned signature, checks every payload hash and compares the whole
owned inventory/guards with the signed installed baseline. It writes only the
external verification record and candidate; **no application files, data or build
outputs are changed**. The Settings button cannot enable installation.

Each installation needs an unexpired (15-minute), conflict-free verification ID,
an explicit `INSTALL THIS RELEASE` confirmation and local-password reauthentication
by a workspace owner or an operator-authorized admin. Approval is recorded durably
with actor, workspace, role and time. The worker rechecks enablement, platform
evidence, expiry, the approver's live membership (owner, or admin still granted;
demotion, blocking, removal or revocation revokes the approval),
baseline digest, candidate digest/signature/hashes and local files before work.

The worker holds a filesystem-exclusive lock, persists each phase with an atomic
fsynced status file, backs up/checksums affected files and the existing `.next`
build, stops the app, confirms the health port refuses connections, revalidates,
applies only additions/changes/deletions, builds with the new embedded commit,
starts the app and checks database readiness plus that exact running commit.
Only then is the signed installed baseline advanced. Unchanged files are not
rewritten. Expect downtime for the build, and disk capacity for a full build
backup plus affected source files. Logs and backups remain in private external
state; no automatic deletion or retention policy is applied.

A failed pre-write revalidation leaves the app unchanged. After stopping/writing,
the worker attempts rollback only with complete checksummed backups, unchanged
guards, publisher-confirmed rollback compatibility and no unexpected edits to
affected files. It stops the app again, restores affected files/the previous
build/baseline, restarts and health-checks the old commit. Unsafe or failed recovery
retains the lock and records `manual_recovery`. Databases are **never** restored.
On Windows command timeout, child-process termination cannot be proven, so manual
recovery is required rather than risking a rollback beside a surviving builder.

## Interrupted jobs and manual recovery

Never automatically steal or delete a lock based on elapsed time/PID alone.
After a worker/power failure the web UI reports the lock and unconfirmed installed
identity; the worker refuses interrupted phases. Do not approve another release.

An operator must inspect `status.json`, `lock/owner.json`,
`backup-<verification-id>/inventory.json`, the signed backup baseline, affected
file hashes, build backup and protected worker log. Confirm all app/build/worker
processes are stopped, preserve a separate recovery copy, and determine whether
affected files can be safely restored without overwriting subsequent client edits.
Restore only application files/build artifacts from verified backups, not data or
secrets. Start/check the chosen release's database readiness and exact commit.
Only after recovery is confirmed, reconcile the signed baseline/status and remove
the **specific inspected** stale lock. An operator may clear the recovered status
and candidate to permit fresh verification; never fabricate an `installed` result.
No automatic crash-resume, key rotation, schema migration, dependency update,
multi-node coordination or zero-downtime deployment is provided.

## Required target-platform acceptance test

Use a disposable Ubuntu instance matching production Node, filesystem, native
dependencies and PM2 configuration, with synthetic client data/secrets and no
production credentials:

- Package two actual reviewed Git commits using the publisher CLI; publish to an
  approved test GitHub repository and exercise latest-release download/check.
- Install the initial source archive without Git, manually provision its trusted
  baseline, run the real Next app and independent worker, then explicitly approve
  a release adding/changing/deleting application files.
- Assert exact manifest hashes, untouched-file mtimes, unchanged config/secrets/
  SQLite/lake hashes, running commit identity, persisted actor/status and locking.
- Reject missing/untrusted baselines, corrupted signatures/payloads, unconfirmed
  compatibility, protected/dependency/migration changes, collisions/local edits,
  linked paths, expired approvals and unauthorized/incorrect-password requests.
- Inject build, stop, restart and health failures; verify the previous build and
  application return healthy with the old commit after safe rollback.
- Interrupt the worker during apply/build and tamper with an affected file; verify
  retained locking/manual recovery and refusal to overwrite the unexpected edit.
- Restart the host/worker and inspect durable status; validate the operator's manual
  recovery procedure, backup disk requirements and service-account permissions.

Local fixture command: `node --test tests/updater.test.ts`. The explicit real-Next
harness is `node tests/updater-next-instance.mjs --isolated-local-only`; it creates
a disposable same-drive sibling directory (at least 2 GiB free space), reuses
installed dependencies via a junction/symlink, uses synthetic data and private
temporary logs, builds with `--webpack`, and cleans up its owned process/files.
It never uses repository data or a production service. Run it from the repo root.
Application validation also uses the existing lint/type checks. **Until the real target-platform
checklist is completed and approved, installation must remain disabled.**
