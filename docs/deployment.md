# Deployment operations

[简体中文](zh-CN/deployment.md)

This guide is for maintainers of Workers connected to Cloudflare Workers Builds. For a new instance, complete [self-hosting](self-hosting.md) first.

## Deployment and release triggers

| Event               | Outcome                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| Pull request        | GitHub Actions runs CI. For PRs targeting `main`, `check` rejects `develop` as the source before checkout |
| Push to `main`      | Deploy the production API, Viewer, Admin and Site                                                         |
| Push to `develop`   | Deploy all four Workers to `access-test`                                                                  |
| Stable `vX.Y.Z` tag | Verify and publish the CLI package and GitHub Release                                                     |

Start each change from the latest `main`. Merge the change branch into `develop` for integration testing. Open the production PR from the original change branch. **Never merge `develop` into `main`**, including by squash, rebase or an intermediate branch. Port individual reviewed fixes from `develop` to a fresh branch from `main` when needed. Shared changes can flow from `main` to `develop`.

Routine branch deployments need no additional approval. GitHub Actions CI and Cloudflare Workers Builds run independently on both pushes. Deployment may finish before CI. Require the GitHub Actions `check` on PRs to `main`. Test branch checks use `check-develop`. Deployments do not apply D1 migrations. Split order-sensitive upgrades into compatible stages.

## Expected Workers Builds settings

Under **Settings → Build**, connect each Worker to the repository with only its listed branch. Use root `/`, an empty build command, caching enabled, watch path `*` with no exclusions, and no preview builds for other branches. Documentation-only pushes also deploy. Each Site deployment invalidates earlier private preview tickets and sessions. Reopen the draft from Admin to continue reviewing it.

| Branch    | Worker             | Deploy command                                                                                                                                           |
| --------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`    | `mote-api`         | `pnpm --filter @mote/api exec wrangler deploy --env=""`                                                                                                  |
| `main`    | `mote-viewer`      | `pnpm --filter @mote/viewer exec wrangler deploy --env=""`                                                                                               |
| `main`    | `mote-admin`       | `node scripts/workers/prepare.mjs admin production && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-production.json --env=""`   |
| `main`    | `mote-site`        | `node scripts/workers/prepare.mjs site production && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-production.json --env=""`     |
| `develop` | `mote-test-api`    | `pnpm --filter @mote/api exec wrangler deploy --env access-test`                                                                                         |
| `develop` | `mote-test-viewer` | `pnpm --filter @mote/viewer exec wrangler deploy --env access-test`                                                                                      |
| `develop` | `mote-test-admin`  | `node scripts/workers/prepare.mjs admin access-test && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-access-test.json --env=""` |
| `develop` | `mote-test-site`   | `node scripts/workers/prepare.mjs site access-test && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-access-test.json --env=""`   |

Manage build credentials and build variables in Cloudflare. Use `NODE_VERSION=24` and pin `PNPM_VERSION` to `packageManager` in the root [package.json](../package.json). On upgrades, review all eight triggers and verify the effective version in the logs. Corepack may prefer the project pin. Keep build credentials separate from runtime secrets. Never use Access or publishing credentials for builds. See [Cloudflare build configuration](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/).

API and Viewer use the top-level production config or `--env access-test`. Admin and Site generate a single-environment config on every build and always use its top-level settings. The test TLS binding and local probe remain separate from these eight connections.

## Validate a rollout

1. Record the target branch, full commit SHA and GitHub CI result.
2. For each of the four Workers in that environment, verify the Build ID, branch, source SHA, outcome and version ID against the active deployment and traffic split.
3. Check `/health` and `/api/health`, then an existing document and its image. Verify successful responses, expected cache behavior, security headers and unchanged image bytes.
4. For authentication or publishing changes, verify anonymous publication rejection, OAuth discovery and the [authenticated capability check](self-hosting.md#access-enabled-deployments). Use only approved non-sensitive samples for user or service writes. A Markdown upload creates a document. A Site update replaces the live snapshot at an existing address. For documentation-only changes, reuse read-only samples and the established authentication baseline.

The Workers deploy independently: a temporary mixed-version window is expected, and one successful Build is not acceptance of the pair. Cross-API/CLI/Viewer changes need two-stage compatibility: first support old and new behavior, then remove old behavior only after both Workers and supported clients have migrated. Server deployment may precede the matching CLI release.

## Managed Worker rollout

Production API and Viewer use `managed` storage. They share the `mote-catalog` D1 database and the private `mote-documents` R2 bucket. Existing Markdown URLs and R2 keys are unchanged. The Viewer checks the catalog before serving documents and assets, with early caching disabled. Keep the owner mapping in the API's `MOTE_PUBLISHERS` secret.

[Production Admin](https://admin.mote.pub/) runs in managed mode (`adminMode: "managed"`). Its dedicated Access application restricts sign-in to the owner. The owner can edit private metadata, organize Markdown links, disable and restore access, and permanently delete documents. The owner can also review Site versions, open previews, roll back and manage access.

Production Site serves stable URLs and version previews on `*.mote.pub/*`. Keep the exact Admin and test routes in place. CLI and MCP publish through the API with `MOTE_SITE_DOMAIN` set to `mote.pub`.

Each environment's [publisher Access application](self-hosting.md#access-enabled-deployments) protects `/api/mcp`, `/api/auth/*` and `/api/v1/*` on its API host. When replacing individual v1 paths, save the original destinations and edit the existing application. Keep its audience, policies and Managed OAuth settings. Verify `test.mote.pub` before changing `mote.pub`. Read back the destinations and test a nested v1 path, a newly covered path, CLI authentication, MCP discovery and public `/api/health`. If verification fails, restore the original destinations in that environment.

A manual deployment updates only the selected Worker. See [preparing each Worker](#preparing-each-worker) for initial setup and manual recovery.

In `access-test`, API, Viewer, Admin and Site share the managed `mote-test-catalog` database and `mote-test-documents` bucket. Both environments enable Site publishing, owner management, private drafts and publication recovery. Each environment's API reconciles publication requests every five minutes.

Keep the preview-only `mote-test-tls` domain binding and its `tls-anchor` Preview in place for wildcard HTTPS. The Site route handles requests under `*.test.mote.pub` except for the exact Admin route.

Admin and Site keep local fixtures for development. Run `pnpm --filter @mote/site --filter @mote/admin build` at the repository root. It dry-runs both fixtures and both target environments. A log marked `(simulation)` uses temporary bindings because the corresponding Worker is disabled. The preparation command refuses to generate a deployment file for a disabled Worker.

| Environment   | Admin Worker and route                      | Site Worker and route                  |
| ------------- | ------------------------------------------- | -------------------------------------- |
| `access-test` | `mote-test-admin` · `admin.test.mote.pub/*` | `mote-test-site` · `*.test.mote.pub/*` |
| `production`  | `mote-admin` · `admin.mote.pub/*`           | `mote-site` · `*.mote.pub/*`           |

Test clients use `https://test.mote.pub` for Markdown and the API, `https://test.mote.pub/api/mcp` for remote MCP, and `https://admin.test.mote.pub` for management. Update older clients and sign in again. Keep separate Access applications for publishing and management. Admin needs both its exact route and the custom domain for TLS.

For a new installation, rehearse each step on `access-test` before a separate production review. Check each live deployment before advancing. Independent builds can finish in either order.

1. Review existing aliases, [proxied DNS and route precedence](https://developers.cloudflare.com/workers/configuration/routing/routes/). Verify TLS for Admin, a site and a preview. On a full setup for `mote.pub`, `admin.test.mote.pub` and `*.test.mote.pub` are deeper than the [Universal SSL coverage](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/). The test Admin uses exact [Worker Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/). Verify wildcard certificate coverage separately before enabling Site. Reserve the exact Admin hostname with a separate owner-only Access application. Verify host-only cookies for API and Admin. Keep service identities out of Admin.
2. Apply migrations 0001 through 0004 to a separate D1 per environment. Review the environment's `storage.databaseName`, `storage.databaseId` and `storage.spaceId` in [targets.json](../scripts/workers/targets.json) alongside the matching API and Viewer Wrangler files. Follow the [migration sequence](migrations.md#optional-catalog-migration). Move Viewer to `migrating` with early cache disabled and verify old links first. Then move API to `migrating` with its private `MOTE_PUBLISHERS` mapping for the owner and automation.
3. Under `publishingWorkers` set that environment's independent `adminAud` and `adminMode: "migrating"`. Set `MOTE_ADMIN_SUBJECT` and a separate random `MOTE_CSRF_SECRET` of at least 32 bytes as Admin runtime secrets. Verify these privately. Deploy read-only Admin and check the exact route and owner access. Run the [inventory and separately approved import](../scripts/migrations/README.md#cutover-order) while Viewer is migrating. Retire legacy writers and repeat with a fresh checkpoint. Require a complete clean pass with `valid = matched = unique` and `inserted = 0`.
4. After reconciliation, move API and Viewer to `managed`. Verify cache revocation before setting `adminMode: "managed"`. Confirm the exact Admin route is live before setting `siteEnabled: true` and deploying Site. Verify the wildcard, unknown-host rejection, cookie isolation and Access coverage for both Site publishing paths. Finally enable `storage.sites: true` with the matching API `MOTE_SITE_DOMAIN`. Check CLI and MCP publication, a stable URL across updates, a preview and rollback using an approved sample.

### Pause writes safely

Identify which entry points must stop. Keep managed reads, current access checks, alias resolution and deletion records in place. Verify that disabled, expired and protected links remain restricted after each change.

| Scope                                | Action                                                                                                                                                                                                                           |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin                                | During maintenance, restrict access to Admin or use a compatible read-only Admin deployment. This affects only the web interface. The generator requires `adminMode: "managed"` while Site serving or access writes are enabled. |
| CLI and MCP management               | Set `storage.management` and API `MOTE_MANAGEMENT_MODE` to `read`. This setting alone leaves publishing available. Check [owner management](#owner-management) with the owner identity.                                          |
| Draft changes                        | Set `storage.drafts` and API `MOTE_SITE_DRAFTS` to `read` and deploy compatible writers, including Admin. Follow [draft rollback](#private-site-drafts) for preview revocation and cleanup.                                      |
| Tracked writes                       | Return `storage.recovery` and API `MOTE_PUBLICATION_RECOVERY` to `read`. Keep status queries and [scheduled reconciliation](#publication-recovery) running.                                                                      |
| New sharing restrictions and aliases | To pause these writes across API and Admin, follow [publication access](#publication-access) and [Site subdomains](#site-subdomains). Keep readers enforcing existing settings.                                                  |

For a complete publishing freeze, also suspend ordinary uploads through both REST and remote MCP using reviewed maintenance controls. Account for clients that can still submit untracked writes. Verify the affected paths with approved samples. Keep the Site Worker and its wildcard route serving existing links. The generator requires `storage.sites` for aliases and drafts, so removing the Site setting alone can invalidate the configuration.

### Preparing each Worker

From the repository root, generate the selected file and check it locally. Substitute `site` in both commands for the Site step. Each generated file contains one environment at the top level. Keep the explicit empty Wrangler environment. Only remove `--dry-run` for a separately approved deployment.

```sh
node scripts/workers/prepare.mjs admin access-test && \
  pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-access-test.json --env="" --dry-run
```

Use these production commands for initial setup or approved manual recovery. The independent build connections above already perform routine branch deployments.

```sh
node scripts/workers/prepare.mjs admin production && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-production.json --env=""
node scripts/workers/prepare.mjs site production && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-production.json --env=""
```

The generator checks the repository configuration only. Verify DNS, TLS, Access, secrets and actual bindings in Cloudflare. Record source revision, build ID, deployed version and traffic for all four Workers. Turning a switch off blocks future preparation. Removing an existing route requires an explicit Cloudflare change.

- Disable early cache hits and purge old edge entries before enabling revocation. From multiple locations check warmed page, image, Site and preview URLs with GET, HEAD, Range and conditional requests. Expect 404 while disabled and normal reads on restore. Previously downloaded browser copies can persist.
- Roll back an individual site through its current version pointer in Admin. After revocation is available, roll back Workers only to builds that still check the catalog. Block affected routes if necessary. Reconcile deletions and disabled records after database recovery before resuming traffic.

### Site subdomains

Production and `access-test` enable custom subdomains under `mote.pub` and `test.mote.pub` respectively. Other installations opt in explicitly. No extra route is needed on an instance that already serves Sites on a proxied wildcard with valid HTTPS. Recheck wildcard coverage, exact routes and authentication cookie scope before rollout. Keep your existing service names reserved.

1. Back up D1 and apply migrations through `0005_site_aliases.sql`. No Site or R2 backfill is needed. Upgrade the readers, API and Admin cleanup code before allowing writes.
2. In the environment's `storage` settings in `scripts/workers/targets.json`, set `aliases` to `read` with `sites: true`. Optional `reservedSubdomains` is an array of additional lowercase labels. Mirror the mode in the matching API Wrangler vars under `MOTE_SITE_ALIASES` and the nonempty list as comma-separated `MOTE_RESERVED_SUBDOMAINS`. The Site and Admin generators use these same settings. Deploy Site first, then Admin and API.
3. After verifying original links, previews and the owner login, set the mode to `write` on all three Workers. Use an approved sample to check creation, rename, rollback and withdrawal at both addresses. Verify that unknown and removed names return 404.
4. To pause new bindings, return to `read`. For an emergency shutdown of alias reads, remove the mode and reserved-name settings from the target and corresponding API vars. Original hosts still serve Sites. Retain the migration and cleanup logic to protect previously used names.

## Publication access

The production and `access-test` configurations enable password and expiration changes in the API and Admin. Reader checks remain active even when writes are off. Review each environment independently.

1. Back up D1 and rehearse restoration in isolation. Apply `packages/storage/migrations/0006_publication_access.sql` after 0005. Check publication counts, lifecycle states, aliases and current deployments. Existing rows default to link access without expiration. No R2 rewrite is needed.
2. Deploy compatible Viewer, Site, Admin and API builds before allowing policy changes. Keep pre-Worker caches off, require HTTPS, and check that the root `/unlock` and Site `POST /_mote/reader` reach the correct Workers. Keep `nodejs_compat` enabled for scrypt in the shared storage package. Test password verification CPU and concurrency on the target Workers plan. If it rejects the previous 220,000-iteration PBKDF2 profile, the owner must reset any affected passwords in Admin.
3. After separate review set `storage.accessWrites` to `true` for the selected environment in `scripts/workers/targets.json` and mirror `MOTE_ACCESS_WRITES = "enabled"` in its API Wrangler vars. The generated Admin config uses the same switch. Require managed storage and a managed Admin. Keep this disabled until all readers and cleanup paths support the new schema.
4. With approved non-sensitive samples verify document images, deep links, aliases, preview hosts, credential isolation, update, rollback, disable, expiry and renewal. Test old clients and warmed URLs. Check that no credentials reach request logs or monitoring.

To stop new policy writes, remove both settings and redeploy the compatible writers. Retain the migration and current readers. After any protected publication exists, never revert to R2-only reads or an older Worker that ignores policies. Keep withdrawal and deletion available. A database restore must reconcile restrictions and revocations made since the backup before traffic resumes.

## Owner management

Management defaults to `off` when omitted. Both API environments explicitly set it to `write`. Treat test and production as separate approvals. No additional migration is needed after the alias and access migrations.

1. Confirm that the API and Viewer use managed storage, that `VIEWER_BASE_URL` matches the HTTPS API origin and that `MOTE_PUBLISHERS` maps the owner. Review **all** clients and automation using that API user. They will share the same management permissions. Use a separate identity for publish-only automation.
2. Verify that the publisher application's `/api/v1/*` rule covers `/api/v1/management` and that the request reaches the API Worker after authentication. Configure the API Worker's `MOTE_MANAGEMENT_SUBJECT` secret with the verified **API Access user subject**. Keep it out of the repository. Do not substitute an email or the Admin application's subject.
3. Set `storage.management` to `"read"` in the chosen environment in `scripts/workers/targets.json` and mirror `MOTE_MANAGEMENT_MODE = "read"` in the corresponding `apps/api/wrangler.toml` variables. Verify owner reads on an approved ID, empty `actions`, denied writes and denied access for other identities. Only `get_publication_settings` should appear among remote management tools.
4. After approval change both settings to `"write"`. Subdomain checks and changes also require the matching Site domain and `MOTE_SITE_ALIASES = "write"`. Access changes require `MOTE_ACCESS_WRITES = "enabled"`. Verify with an approved sample over CLI and both MCP transports. Check that a stale revision fails and older publishing clients still preserve settings.

To pause writes, switch both settings back to `"read"`. To disable management, omit both settings. Preserve all reader checks and stored policies. The owner can complete pending password setup in Admin.

## One-click links

Production uses `write` for one-click links. The owner can issue, rotate, check and revoke links for password-protected Markdown documents and Sites. A tracked publish request for a new document or Site issues a link only when the owner explicitly requests one. Existing publications keep their current access settings. `access-test` keeps the feature off.

For a new rollout, use the same environment and D1 database for all four Workers. Deploy in this order.

1. Keep `storage.shareLinks` and `MOTE_SHARE_LINKS` unset. Deploy compatible API, Admin, Viewer and Site builds. Back up D1, rehearse restoration and apply `packages/storage/migrations/0011_share_links.sql` after 0010. Verify that the three new tables are empty. Existing publications, passwords, R2 objects and URLs need no conversion.
2. Verify HTTPS at the instance root and on every live Site host. Confirm that `GET /s` and `POST /s` reach Viewer without redirects, caching, Access login or request body logging. Keep the existing owner protection on `POST /api/v1/management`. Leave the feature off where HTTPS is incomplete.
3. Set `storage.shareLinks` to `"read"` for the target in `scripts/workers/targets.json`. Mirror `MOTE_SHARE_LINKS = "read"` in both API and Viewer Wrangler vars. Set Viewer's `MOTE_SITE_DOMAIN` to the instance hostname and mirror the API's alias settings. Admin and Site configs are generated. Verify both readers and the owner's `share-link-capabilities` response. This mode allows status and redemption. Owners with access write permissions can also revoke links.
   In a fresh browser, open `/s` with a dummy fragment and inspect the response and network traffic after CDN processing. Require `Cache-Control: no-store, no-transform`, a single inline script authorized by its SHA-256 hash and no analytics or challenge scripts. Verify that the fragment is cleared before the form submits. Keep issuance off if this check fails.
4. After verifying all four builds, change the same three mode settings to `"write"`. Issuance requires managed storage, writable owner management, access writes and writable publication recovery. Test protected creation, alias changes, rotation, separate password and link sessions, expiry and withdrawal on approved samples. Keep secrets out of logs and screenshots.

For rollback, return to `"read"` first. Keep revocation available. Before restoring older policy writers, revoke outstanding links, verify that existing grants and handoffs fail, then disable redemption. Retain the schema and managed reader checks.

## Private Site drafts

Drafts are off by default. The following steps require independent review for each environment. Use isolated storage and approved, non-sensitive sample files.

1. Back up the catalog and rehearse restoration. Apply `packages/storage/migrations/0007_site_drafts.sql` after 0006. Confirm existing pointers, aliases, reader settings and version previews are unchanged. No R2 rewrite is needed. Update all API, Admin and Site Workers with the feature off. Direct deploys and rollbacks must advance `live_generation` and deletion must wait for draft uploads.
2. Check managed storage, enabled Sites, the exact Admin route, wildcard HTTPS, owner-only Admin Access and API Access coverage of `/api/v1/sites/*` and `/api/v1/management`. Check that API and Admin credentials stay off preview hosts. HTTP alone cannot validate this flow.
3. In the environment's `storage` settings in `scripts/workers/targets.json`, set `drafts` to `read`. Mirror it in the corresponding API Wrangler vars as `MOTE_SITE_DRAFTS`. Require `management` to be `read` or `write`. The API enforces both switches. Admin checks its own owner and managed mode independently. Prepare and deploy Site first, then Admin and API. Each fresh Site preparation generates `MOTE_SITE_DRAFTS_EPOCH` in UTC milliseconds. Earlier preview sessions and tickets stop working. Always prepare a fresh configuration when re-enabling or rolling back. Never reuse an older prepared artifact.
4. Use a disposable draft pre-seeded for the test owner in isolated test storage (both the D1 catalog and R2 objects). Keep draft mode at `read` and leave production disabled. In a real HTTPS browser, verify owner lookup, preview handoff, anonymous denial for HTML, HEAD and assets, and withdrawal after disabling the test Site. Only after separate approval for the test environment, enable `write` for Admin and API via the shared draft mode. API changes also need write access in owner management. Verify two drafts against an unchanged live address, promotion without a second upload, stale rejection, discard and cleanup.
5. To suspend new changes, return draft mode to `read` on the writers. Admin can finish an already authorized cleanup. To revoke previews, also disable drafts on Site. Keep compatible writers and cleanup code until no drafts or jobs remain. Never downgrade to code that misses live changes or in-flight draft writes.

## Publication recovery

Recovery is off by default. Keep test and production approvals separate. No reader Worker needs the new flag.

Verify the [capability query](self-hosting.md#access-enabled-deployments) before client upgrades. In `off` mode ordinary uploads can proceed without tracking. In `read` mode the recovery-aware CLI and local MCP stop even ordinary uploads after the probe. Plan a maintenance window. Older clients and untracked remote MCP requests can still write. In `write` mode verify the returned `actions` for each intended publisher.

1. Deploy compatible code with recovery off. Back up D1, rehearse restoration and apply [0008](../packages/storage/migrations/0008_publication_requests.sql) after 0007. Verify the existing document and Site paths before enabling tracking. No R2 backfill is needed.
2. Verify that `/api/v1/*` protects the capability query at `/api/v1/operations` and tracked writes under it, including `/api/v1/operations/publish`. Keep the same publisher mapping, OAuth and management subject. Verify the exact HTTPS origin against `VIEWER_BASE_URL`. Admin uses its own existing Access application. Retain protection for `/api/mcp`.
3. In that environment's `storage` in `scripts/workers/targets.json`, set `recovery` to `read`. Mirror it as `MOTE_PUBLICATION_RECOVERY` in the API Wrangler vars. Configure `crons = ["*/5 * * * *"]` under the corresponding API `[triggers]` or `[env.access-test.triggers]`. Verify the effective trigger in each environment. Rebuild the managed Admin configuration if using drafts. Validate the capabilities response and confirm tracked writes are rejected.
4. After approval set both mode values to `write`. Use an approved fixture to interrupt the response and confirm that status returns one receipt. Check reuse, identity isolation, later versions and withdrawal. For [drafts](#private-site-drafts), also verify the owner can reload Admin and check a promotion without posting it again.
5. Monitor scheduled runs, unresolved leases, cleanup backlog and D1 growth. Allow 8 in-flight operations per principal and 64 per space, 30 and 300 failed operations per hour, and 60 and 600 status queries per minute respectively. Each pass reconciles up to 10 expired tracked requests and 10 expired untracked Site uploads, then processes up to 10 cleanup jobs. The lease lasts 15 minutes. Cleanup starts at least 15 minutes after both failure confirmation and lease expiry. It checks the prefix again at least 15 minutes after emptying it. Any late objects restart the wait. This assumes in-flight puts finish before the last check. Investigate orphaned objects if storage interruptions exceed that window. Investigate fenced tasks with inconsistent evidence manually. Never force a replay.

Site updates and draft saves without an `operationId` also have a 15-minute internal lease. For existing installations, apply [0009](../packages/storage/migrations/0009_pending_site_uploads.sql) after 0008 to index pending uploads. Upgrade Admin before the API that runs scheduled recovery. Older Admin versions only check pending audits and could finish deleting a Site while a timed-out upload is still draining. Keep the schedule active in `read` or `write` mode. Once upload cleanup finishes, retry whole-site deletion in Admin.

To roll back, return both switches to `read`. Keep the scheduled handler, Access routes, required draft read permissions and compatible code available until pending work drains and the last 30-day window has elapsed. Check cleanup and expiry processing before disabling the trigger. Keep the digest reservations and migration in place.

## Markdown release checklist

Use this checklist for changes to Markdown syntax or reading interactions. Keep
version-specific behavior and upgrade instructions in [Changelog](../CHANGELOG.md);
the [Markdown reference](markdown.md) describes the complete supported format.

- [ ] Record the intended source commit and successful CI checks.
      Include documentation checks, Worker dry-runs and CLI package verification.
      Local browser checks complement CI; record each browser, viewport and unverified device or interaction.
- [ ] Compare both language guides, the support matrix and [publishable specimens](markdown.md#publishable-specimens) with the implementation.
      Check syntax, processing limits and fallback behavior. Add an example when a new capability needs one.
- [ ] Test the CLI/local stdio MCP and Viewer together when shared parsing changes.
      Include images inside affected structures and image-like text in code or plain-text definitions.
      Verify image discovery, deduplication and unchanged source bytes. A Viewer update cannot recover assets omitted during an earlier publication.
- [ ] Test mixed content: folded sections, tabs, code copying, images and footnotes.
      Check keyboard navigation and focus return, narrow and dark views, no-JavaScript reading, printing and deep links.
      Verify matching GET/HEAD CSP. Record partial coverage explicitly.
- [ ] Update affected, useful captures in [the screenshot inventory](assets/screenshots/README.md).
      Record their source and validation limits. Preserve brand assets in `docs/assets/`.
      Republish specimens when their source or bundled assets change, and record the new URLs.
      Viewer styling alone does not require republication; verify existing pages after rollout.
- [ ] Check licenses for added dependencies or copied resources.
      Record each source, version and license. Verify required notices in the actual distributed artifacts.
- [ ] Prepare the CLI release version before tagging.
      Move relevant `Unreleased` entries into a dated version section. Match the CLI package version and stable tag.
      Explain the client/Viewer upgrade order and rendering changes to existing documents.
- [ ] Verify all four Worker rollouts independently using [Validate a rollout](#validate-a-rollout).
      Record the installed publisher version used for publication checks.
      A merged PR, successful dry-run or CLI release does not prove the production revisions or behavior.

## Failed builds, retry and rollback

Inspect the affected Worker's Build log and current deployment first. Record the commit, Build ID, current version and intended recovery version. Keep credentials and private document URLs out of reports.

| Observation                              | Action                                                                                                  |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Initialization, install or build failure | Resolve the prerequisite; read the active version rather than inferring it from the failed Build alone. |
| Only one Worker deployed                 | Inspect both versions and compatibility; there is no shared transaction or automatic pair rollback.     |
| Deploy timed out or outcome is unclear   | Read back the active version and traffic before retrying; deployment may have succeeded.                |
| Builds succeeded but basic checks failed | Do not accept the rollout. Check routing, runtime behavior and Cloudflare security challenges.          |
| A newer commit is already deployed       | Review whether the older Build is still appropriate before retrying.                                    |

A maintainer performs retries and rollbacks in Cloudflare Dashboard after reviewing the exact target. Before retrying, recheck the current commands, branch, variables and credentials; do not assume the original settings are frozen. Before rollback, select known compatible Worker versions and account for pending automatic builds that could supersede recovery. Prefer a reviewed source correction through a PR when appropriate.

Worker rollback does not restore R2 data or independently managed DNS, Access policies and other infrastructure. Check routes, bindings and secrets against the intended state. Do not disable Access, enable alternate publishing hosts or delete R2 data to work around deployment failure. After recovery, repeat health, authentication rejection and existing document/image checks; verify real publishing separately when authorized.

## CLI release operations

Before pushing a stable tag, verify that it points to the intended commit and matches `apps/cli/package.json` and a non-empty changelog section. The workflow validates and packs the CLI, checks npm/tag/Release identity, publishes through OIDC, then creates or reconciles the GitHub Release. It does not deploy Workers.

For a failed release, inspect the original Actions run and preserve its manifest, tarball and result artifacts: `mote-release-<run-id>`, `mote-npm-result-<run-id>-<attempt>` and `mote-release-result-<run-id>-<attempt>`. Investigate uncertain publication outcomes against npm and GitHub before rerunning; identical results can be reconciled, while conflicting bytes or identity stop the workflow. Do not move a published tag, overwrite assets or add a long-lived npm token to bypass an error.

After `npm publish`, the workflow confirms registry visibility with up to six reads,
waiting 1, 2, 4, 8 and 15 seconds between absent-version responses. These waits add
30 seconds at most, excluding request time. Only confirmation reads are retried;
automatic republishing is not attempted. Registry failures and identity or tarball
conflicts stop confirmation instead of being treated as absence.

If `NPM_OUTCOME_UNKNOWN` remains, inspect `npmPublish` in the run summary and result
artifacts. `outcome: returned` means the publish command completed successfully;
`outcome: error` includes a bounded classification such as `NPM_PUBLISH_E403` or
`NPM_PUBLISH_ETIMEDOUT`. Unknown errors remain generic. This records command outcome
separately from verified publication; it does not expose raw npm output or credentials.
Compare registry metadata and package bytes before deciding whether to rerun.

## Retiring old deployment resources

Inventory old GitHub environment credentials, deployment variables and Actions artifacts against current workflow references before removal. Record exact targets and obtain cleanup approval. Deleting a GitHub secret copy does not revoke its Cloudflare token; identify the token and its other consumers before a separate revocation.

Preserve the active Workers Builds credential, npm Trusted Publishing, GitHub Release assets, current Worker versions, R2 documents, Access resources and historical evidence still needed for an incident. Retiring GitHub deployment automation does not authorize deleting the test Worker pair or its bucket.

## Migration history

<a id="production-domain-cutover"></a>

The [production domain cutover](migrations.md#production-domain-cutover) records the move to `mote.pub`. Clients still using the old default domain should follow [Moving to mote.pub](migrations.md#moving-to-motepub).

## Markdown versions

Production uses `write` mode so owners can update Markdown at the same URL and roll back to earlier versions. Admin also lets owners preview versions privately and delete non-current versions. `access-test` keeps document versions off. Apply D1 migrations separately from branch deployments and keep readers compatible throughout the rollout.

1. In a local copy, rehearse backup and restoration of the catalog and content. Apply all migrations in order through [0010](../packages/storage/migrations/0010_document_versions.sql) separately per managed instance. Verify existing request counts, pending leases, old URLs and access controls. No Markdown re-upload or full backfill is needed.
2. Deploy compatible Viewer, API and Admin builds before enabling writes. Confirm both managed readers and cleanup use version-aware storage, Worker execution precedes caching, and scheduled recovery is active. Check the active SHA of all four Workers. Do not assume a deployment order.
3. Review Access coverage separately for `/api/v1/document-versions` and `/api/v1/document-versions/*` on the API host. Keep the existing owner mapping, audience and OAuth configuration. Check unauthenticated rejection, owner-only discovery and a read-only history lookup. Set `storage.documentVersions` in the environment target and matching API `MOTE_DOCUMENT_VERSIONS` to `read`. Admin uses the generated configuration.
4. After read checks, use `write` only with owner management and recovery both writable. Use approved test material to verify same-address replacement, direct images, history, rollback, expiry, withdrawal, cleanup and interrupted writes. Repeat on the intended environment after checking its own migration and builds.
5. To halt writes return to `read`, drain existing tasks and keep operation queries and cleanup running. Keep version-aware readers and storage. An older reader could expose a retired first version. Never revert only the database without reconciling R2.
