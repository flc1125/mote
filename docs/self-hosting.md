# Self-hosting Mote

[简体中文](zh-CN/self-hosting.md)

The default Markdown setup uses two Cloudflare Workers and one private R2 bucket. It needs no database. Site publishing and owner management require the optional D1 catalog.
This guide explains how to deploy an instance at `https://<your-domain>`.
Small workloads may fit the free tier; see [costs](#costs) and rendering capacity below.

## Choose a deployment path

| Goal                                                     | Procedure                                                                                                    |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| New token-mode instance                                  | Follow steps 1–8 below.                                                                                      |
| New Access instance with browser login or Service Tokens | Use steps 1–3 and 6 for resources and DNS, then follow the [Access procedure](#access-enabled-deployments).  |
| Existing token instance moving to Access                 | Follow the ordered [migration and rollback procedure](migrations.md#migrate-an-existing-instance-to-access). |

A new Access instance does not need to be deployed in token mode first.
In step 1, use the [Access authentication configuration](#access-enabled-deployments), not the token settings.
Skip the token-specific steps 4, 7 and 8.
See [authentication](authentication.md) for client configuration.
Installing an npm package does not deploy Workers; repository workflows are described under [deployment automation](#deployment-automation).

> Commands below use `<your-domain>` as a placeholder — replace it with your own (sub)domain, e.g. `mote.example.com`.

## Prerequisites

- A [Cloudflare account](https://dash.cloudflare.com/sign-up) with a domain added as a **zone** (nameservers pointing to Cloudflare)
- Node.js 26 and the pnpm version pinned by `packageManager` in the root [package.json](../package.json)
- A checkout of this repository:

```bash
git clone https://github.com/flc1125/mote.git
cd mote
pnpm install --frozen-lockfile
```

The steps below use the **top-level configuration**, selected explicitly by `--env=""`; the repository's `access-test` environment belongs to a separate project-specific deployment.

## 1. Configure your deployment targets

Choose your Worker names, hostname and R2 bucket before creating resources or setting secrets. The examples use `mote-api`, `mote-viewer` and `mote-documents` in your own Cloudflare account; substitute your chosen names consistently if those names are already in use.

For a new R2-only instance, remove the top-level `[[d1_databases]]` table from both Worker configs and set `MOTE_STORAGE_MODE` to `"r2"`. Existing managed instances must keep their D1 bindings and leave the Viewer's early cache disabled.

In `apps/viewer/wrangler.toml`, edit the top-level fields and R2 binding and enable early caching.

```toml
name = "mote-viewer"
routes = [{ pattern = "<your-domain>/*", zone_name = "<your-zone>" }]

[vars]
MOTE_STORAGE_MODE = "r2"

[cache]
enabled = true

[[r2_buckets]]
binding = "DOCUMENTS"
bucket_name = "mote-documents"
```

In `apps/api/wrangler.toml`, edit the top-level fields and R2 binding. For a new R2-only instance, replace the production `[vars]` block with the example for your auth mode. Omit the Site domain, alias, management, access-write, draft and recovery settings until you configure [managed publishing](#optional-managed-publishing).
For **token mode**, use the `[vars]` below. Remove `MOTE_ACCESS_ISSUER`, `MOTE_ACCESS_AUD` and `MOTE_ACCESS_HOSTNAME`, which belong to the project's Access deployment.
For **Access mode**, replace these token settings with your own [Access configuration](#access-enabled-deployments).

```toml
name = "mote-api"
routes = [{ pattern = "<your-domain>/api/*", zone_name = "<your-zone>" }]

[vars]
MOTE_STORAGE_MODE = "r2"
VIEWER_BASE_URL = "https://<your-domain>"
MOTE_AUTH_MODE = "token"

[[r2_buckets]]
binding = "DOCUMENTS"
bucket_name = "mote-documents"
```

These are excerpts to replace existing values, not complete files or extra TOML tables to append. Keep each file's `main` and compatibility date. Both Workers must bind the same bucket.

`<your-zone>` is the DNS zone name (for example `example.com`). The API owns `/api/*`; the Viewer owns the remaining paths. Both use Routes with proxied DNS, and the most specific route wins. Cloudflare Routes take precedence over Custom Domains on the same hostname.

Before using `pnpm build` or enabling CI in a fork, adapt the [fork build checks](#fork-build-checks).
Step 5's app-specific Wrangler dry-runs check bundling independently of the project's target allowlists.

Token-only staging may use `workers_dev = true` without routes, with the API's `VIEWER_BASE_URL` pointing at the Viewer hostname. Access mode requires a protected hostname with workers.dev and preview URLs disabled.

## 2. Log in to Cloudflare

```bash
pnpm --filter @mote/api exec wrangler login
```

This opens a browser to authorize Wrangler. Select the account containing your DNS zone and intended Worker resources; configure `account_id` in both top-level Worker configs if you need to disambiguate accounts.

## 3. Create the R2 bucket

```bash
pnpm --filter @mote/api exec wrangler r2 bucket create mote-documents
```

## 4. Generate and store your publish token

```bash
openssl rand -hex 32
```

Save the output somewhere safe — it becomes your `MOTE_TOKEN` for the CLI/MCP. Then set it as the API Worker's secret (paste it when prompted):

```bash
pnpm --filter @mote/api exec wrangler secret put MOTE_TOKEN --env=""
```

The secret command uses the API Worker name and account selected above. If Wrangler prompts to create that Worker, confirm the selected name. Rotate by setting a replacement and updating the clients that use it; keep the value out of Git and shared logs.

## 5. Deploy

First check that each configured Worker bundles successfully. These commands do not upload a Worker or validate live DNS/Access settings:

```bash
pnpm --filter @mote/api exec wrangler deploy --dry-run --env=""
pnpm --filter @mote/viewer exec wrangler deploy --dry-run --env=""
```

Then deploy the selected top-level configuration:

```bash
pnpm --filter @mote/api exec wrangler deploy --env=""
pnpm --filter @mote/viewer exec wrangler deploy --env=""
```

## 6. Add the DNS record

Worker routes need a proxied DNS record for the hostname. In the Cloudflare dashboard: your zone → **DNS → Records → Add record**:

- Type: `AAAA`
- Name: your subdomain (e.g. `mote`)
- IPv6 address: `100::`
- Proxy status: **Proxied**

(The record is a placeholder — requests are intercepted by the Workers routes before any origin.)

## 7. Verify

```bash
curl https://<your-domain>/health          # viewer: {"status":"ok"}
curl https://<your-domain>/api/health      # API:    {"status":"ok"}
```

From the repository root, publish a small fictional test document using the token you saved in step 4:

```bash
export MOTE_TOKEN="<your-token>"
export MOTE_API_URL="https://<your-domain>"
export MOTE_AUTH_MODE="token"
pnpm --filter @mote/cli build
node apps/cli/dist/cli.js docs/examples/weekly-report.md
```

Open the printed URL and confirm the report and its remote image render. To check local-image uploads, publish `docs/examples/markdown-compatibility.md` and check that both logo references resolve to one uploaded asset. Each Markdown upload creates a new document.

Check document headers with `curl -I <published-url>`: browser `Cache-Control` should specify `max-age=300`, and the Cloudflare CDN policy should specify `max-age=31536000`. Repeated requests reaching the same edge can show `cf-cache-status: HIT`; the first miss after a new Worker version is expected. A dry-run alone does not verify this deployed cache behavior.

## 8. Configure your clients

CLI (`~/.config/mote/config.json`):

```json
{
  "apiUrl": "https://<your-domain>",
  "authMode": "token",
  "token": "<your-token>"
}
```

Remote MCP (`publish_markdown` tool):

```text
URL:   https://<your-domain>/api/mcp
Header: Authorization: Bearer <your-token>
```

## Optional managed publishing

The steps above keep Markdown on R2. The checked-in Site and Admin Wrangler files are **local fixtures** with no remote routes. Generate separate deployment files from reviewed targets using the [rollout guide](deployment.md#managed-worker-rollout).

1. Follow the [catalog migration](migrations.md#optional-catalog-migration). Each environment needs its own private R2 bucket and D1 database. Bind the same `DOCUMENTS` and `CATALOG` to the Workers in that environment. Set the API's private `MOTE_PUBLISHERS` mapping from verified identities to a space and distinct actor IDs. A static-token instance uses the `token` key.
2. After reconciliation, API and Viewer both need `MOTE_STORAGE_MODE=managed`. For Sites, set the same mode on the Site Worker. Use the bare root hostname for `MOTE_SITE_DOMAIN` on API and Site, and its exact HTTPS origin for `VIEWER_BASE_URL` on API. Verify `publish_html` in remote MCP discovery. Keep Site disabled until the wildcard and credential isolation checks pass.
3. Admin requires its own Access application, audience, issuer verification, exact host, owner `MOTE_ADMIN_SUBJECT`, matching `MOTE_SPACE_ID` and a private random `MOTE_CSRF_SECRET` of at least 32 bytes. In `migrating` mode management is read-only. Set `MOTE_SITE_DOMAIN` to the same root as API and `MOTE_ACCESS_HOSTNAME` to `admin.` plus that root. Admin derives its origin and public links from those bindings. Keep cookies host-only. See the [rollout checks](deployment.md#managed-worker-rollout).
4. Follow the [feature migration order](migrations.md#feature-migrations) for [subdomains](deployment.md#site-subdomains), [passwords and expiration](deployment.md#publication-access), [owner management](deployment.md#owner-management), [drafts](deployment.md#private-site-drafts) and [recovery](deployment.md#publication-recovery). Each feature needs a separate rollout.

## Costs

Small workloads may fit the free tier. Plan against your account's current Worker request/CPU limits and R2 storage/operation allowances; domain registration and usage beyond included quotas may add costs. In R2-only mode, a cache hit can serve a document before the Viewer runs. In `migrating` and `managed` modes, budget for Viewer execution and D1 checks before document and image reads. Immutable publishing continually adds stored bundles, and remote image availability is outside your instance's control.

Formulas and diagram layout have [rendering budgets](markdown.md#rendering-budgets), but those budgets do not guarantee that every supported document fits a free plan's CPU allowance. Check representative cache misses when choosing capacity.

<a id="access-enabled-deployments-unreleased"></a>

## Access-enabled deployments

Use a separate hostname, Worker pair and R2 bucket for validation. The repository's `access-test` environment is project-specific: replace its account, routes, bucket and identity values rather than deploying it unchanged.

The test API and Viewer serve `test.mote.pub`. Admin serves `admin.test.mote.pub` with its own Access application. These Workers share the private `mote-test-documents` bucket and `mote-test-catalog` database. The logical environment name is `access-test`. `apps/auth-probe` uses fake account/identity values and no routes for local regression tests and dry-run builds only; never point it at live resources.

Use the same publisher Access application for these paths on `<your-domain>`. Verify coverage of exact paths and subpaths. Keep Admin on its own host and Access application.

| When                                           | API paths                                    | Purpose                                                                             |
| ---------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------- |
| Publishing and login                           | `/api/mcp`, `/api/auth/*`, `/api/v1/publish` | Remote tools, identity and Markdown uploads                                         |
| Before using a recovery-aware CLI or local MCP | `/api/v1/operations`                         | Capability check even when recovery is off. Also serves status queries when enabled |
| Site publishing                                | `/api/v1/sites` and `/api/v1/sites/*`        | Creation, updates and enabled draft uploads                                         |
| Owner management or private drafts             | `/api/v1/management`                         | Settings and draft actions                                                          |
| Tracked writes                                 | `/api/v1/operations/*`                       | Verify coverage before enabling tracked submissions                                 |

Before upgrading clients, use the intended publisher identity to send `POST /api/v1/operations` with `{"action":"capabilities"}`. With recovery disabled, expect HTTP 200, `mode: "off"` and `actions: []`. Ordinary uploads can proceed without an explicit operation ID. A `401` or `403` stops the upload. Check the API path, login and publisher mapping. Anonymous requests must receive no capability data. MCP login alone does not test this path.

1. Configure Zero Trust with your identity provider and an explicit publisher Allow policy. Apply the coverage above. Keep health checks and required public OAuth metadata reachable. Leave document and asset routes to the Viewer's reader checks.
2. Enable Managed OAuth and the localhost/loopback callback support required by your actual clients. Do not allow arbitrary public callback wildcards. Discover the exact MCP resource and authorization issuer; use a pre-registered client and exact callback for the tested Codex flow in [the MCP guide](mcp.md#codex).
3. Choose token and authorization-session durations for your risk level. Set `grant.access_token_lifetime` and `grant.session_duration` under `oauth_configuration`. These are separate from the ordinary application session duration. For an API update:
   - GET the current application configuration.
   - Preserve the other fields and PUT the complete configuration with the intended change. Never PUT only a partial configuration.
   - Independently GET the application again and compare the exact durations.
   - See [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/).
4. Add a separate Service Auth policy only if machine publishing is needed; select specific tokens and restrict the policy to this application. See [machine publishing and rotation](authentication.md#machine-publishing).
5. In your API Worker's configuration, preserve routes/bindings and replace the existing auth vars with the following example. `MOTE_ACCESS_HOSTNAME` is the protected API host, not a different Viewer host. Never use the test application's AUD for production.

```toml
workers_dev = false
preview_urls = false

[vars]
MOTE_STORAGE_MODE = "r2"
VIEWER_BASE_URL = "https://mote.example.com"
MOTE_AUTH_MODE = "cloudflare-access"
MOTE_ACCESS_ISSUER = "https://your-team.cloudflareaccess.com"
MOTE_ACCESS_AUD = "<your-application-aud>"
MOTE_ACCESS_HOSTNAME = "mote.example.com"
```

6. Review the environment, Worker names, route precedence and bucket before deploying.
   For the top-level configuration, use the commands in [step 5](#5-deploy) after completing the Access configuration.
   For a named test environment, select that environment explicitly instead of using the production command.
   Require separate approval before changing an existing production deployment.
7. Follow [CLI login/status/publish/logout](authentication.md#user-login-cli-and-local-stdio) and [Codex](mcp.md#codex). Verify each result:
   - Anonymous publication is rejected.
   - The metadata resource equals the full `/api/mcp` URL.
   - Authorized users and configured Service Tokens can publish.
   - Invalid credentials are rejected.
   - A link-only sample and its images open without publisher login. Check that protected images enforce the same restrictions as the document.
   - Alternate Worker hosts cannot publish.
   - Record versions and outcomes without secrets.

Access issues opaque client tokens; Mote validates the signed identity assertion supplied by Access rather than decoding that token. The API requires HTTPS and its configured host, validates the assertion signature/issuer/AUD/time/type/identity, and fails closed. It does not trust an email header, Cookie, client ID or management API token as identity. See [security](security.md#5-发布鉴权与凭据管理).

For an existing token deployment, use the ordered [migration and rollback steps](migrations.md#migrate-an-existing-instance-to-access). OAuth approval does not grant permission to deploy or change production.

## Fork build checks

`pnpm build` validates this project's exact production and test configuration. Before using that command or enabling CI in a fork:

1. Update `scripts/workers/targets.json` with your resource names, hostname, zone and account.
2. Adapt `scripts/workers/config.mjs` for your authentication variables and environments.

The API expectation is currently fixed to Access mode. Changing only Wrangler's domain or selecting token mode will fail this check.
The app-specific Wrangler dry-runs in step 5 can check bundling without these project allowlists.

## Deployment automation

Production `mote-api` and `mote-viewer` deploy independently through Cloudflare Workers Builds whenever `main` is pushed. GitHub Actions runs CI on PRs and `main`; stable `vX.Y.Z` tags publish only the CLI package and GitHub Release. There is no GitHub manual Worker deployment workflow.

Connect each production Worker to your repository only after its resources, routes and authentication have been reviewed. Use the [Workers Builds settings](deployment.md#expected-workers-builds-settings): workspace root `/`, an empty build command, and the app-specific filtered Wrangler deploy command. Configure build credentials and build-only variables in Cloudflare; runtime secrets remain separate. The commands in step 5 remain available for initial self-hosting and explicitly approved manual work.

Adapt the [fork build checks](#fork-build-checks) before enabling CI.
The CLI release code also fixes the repository and package names to `flc1125/mote` and `mote-cli`.
Review `scripts/release/` and npm Trusted Publishing before enabling package releases in a fork.

API and Viewer must converge on the same expected source SHA. Verify Admin and Site separately for [managed publishing](deployment.md#preparing-each-worker). Use backward-compatible changes while they roll out independently, and follow [deployment operations](deployment.md) for verification, failures, retries and rollback. Workers Builds does not provision your DNS, R2 or Access policies. This production setup does not automatically deploy the separate `access-test` environment.

## Next steps

- [Deployment operations](deployment.md) — failed runs, reruns and manual recovery
- [CLI reference](cli.md) — options, config, scripting
- [MCP guide](mcp.md) — remote and stdio integrations
- [Architecture](architecture.md) — how the pieces fit
