# Markdown catalog migration

The checked-in API and Viewer still use `r2`. The migration reads only legacy
`documents/<id>/manifest.json` bundles. It never changes R2. Applying a page
inserts missing index entries and leaves existing management fields intact.

## Local rehearsal

Run from the repository root with Node.js 26 and the pinned pnpm. The local
fixture has its own D1 database and R2 bucket. The automation test seeds a
document and exercises resume, two imports and a deletion marker.

```sh
pnpm test:automation scripts/migrations
scratch=$(mktemp -d)
pnpm --filter @mote/api exec wrangler d1 migrations apply CATALOG \
  --config ../../scripts/migrations/wrangler.fixture.jsonc --local --persist-to "$scratch/state"

node scripts/migrations/backfill-documents.mjs --target local --space-id sample \
  --persist-to "$scratch/state" --checkpoint "$scratch/scan.json"

node scripts/migrations/backfill-documents.mjs --target local --space-id sample \
  --persist-to "$scratch/state" --checkpoint "$scratch/pass1.json" --apply
```

The example starts empty. Omit `--apply` for a read-only inventory. The script
saves a private checkpoint after each page, including the opaque cursor and
IDs that need attention. Keep it outside the repository and logs. Use
`--page-size` to bound objects per page and `--max-pages` to pause. Repeat the
same command to resume an incomplete pass. Use a fresh file for each new pass.
A checkpoint is tied to its environment, resources, space and write mode.

A complete pass exits with code 2 on invalid bundles, catalog conflicts,
residual objects after deletion or count differences. Inspect the private
checkpoint. An interrupted run exits with code 1. The last saved page is safe
to replay. A successful partial run reports `complete: false`.

## Cutover order

1. Prepare a dedicated D1 database per environment using the
   [catalog migration](../../packages/storage/migrations/0001_catalog.sql).
   Before enabling site updates or rollbacks, also apply
   `packages/storage/migrations/0002_site_versions.sql`.
   This adds a nullable expected revision to the operation log. Existing rows
   remain valid and do not require a backfill.
   Apply `packages/storage/migrations/0003_retired_previews.sql` next,
   before enabling this version of the Site publishing API or Admin. Both use
   the registry of retired preview digests. Update all writers before allowing
   deletion so an older writer cannot reallocate a retired host.
   Whole-site cleanup waits for outstanding deploy operations. If an interrupted
   writer stays pending, reconcile its operation against the deployment and
   confirm the writer has stopped before marking an abandoned upload failed.
   Never expire active writes solely by age. Resume cleanup in Admin.
   Review `storage.databaseId`, `storage.databaseName`, `storage.spaceId`,
   `storage.api` and `storage.viewer` in [targets.json](../workers/targets.json)
   together with the corresponding Wrangler bindings. Remote targets require a
   Viewer in `migrating` mode and the matching space. Only local runs accept
   `--persist-to`.
2. Switch the Viewer to `MOTE_STORAGE_MODE=migrating` with `CATALOG` bound and
   early Worker caching disabled. Only a successful lookup with no row can
   fall back to a legacy manifest. Verify old links, images and HEAD requests.
3. Bind the API to the same database and configure `MOTE_PUBLISHERS` privately.
   Map verified subjects to distinct audit IDs. For example, the following
   fictional bindings share a space.

   ```json
   {
     "spaceId": "sample",
     "actors": { "user:example-subject": "owner", "service:example-service": "automation" }
   }
   ```

   A token-based self-hosted instance can explicitly map the key `token`.
   Switch the API to `migrating`. Both REST and remote MCP now reserve IDs
   before writing to `managed/documents/`. If a response is uncertain,
   reconcile the operation ID against `operations` and `publications` before
   retrying. The historical scan never activates managed objects.

4. Inventory first. After a separately approved import and retirement of all
   old writers, repeat the import with a fresh checkpoint. Require a complete
   clean pass with `valid`, `matched` and `unique` equal and no new inserts.
   Count active and disabled legacy rows. Resolve discrepancies before
   switching to `managed`, which disables fallback. Keep management actions
   unavailable until all read paths and caches have been verified.

Production deployment, remote inventory, writes and cleanup require separate review.
