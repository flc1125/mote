# Mote CLI Reference

[简体中文](zh-CN/cli.md)

Use `mote` to publish Markdown or [static sites](#static-sites) and print the resulting URL. The same package includes a [local MCP server](mcp.md#local-mcp-stdio).

Use an Access-enabled deployment for OAuth/service authentication. See [authentication](authentication.md) for setup, secure storage and mode selection, and the [changelog](../CHANGELOG.md) for version-specific upgrade notes.

```bash
mote <markdown-file>
# equivalent to
mote publish <markdown-file>
```

## Installation

The npm package requires Node.js 20.19.0 or newer.

```bash
npm install -g mote-cli
```

**From source** (recommended development environment: Node.js 26 and the pnpm version pinned in the root `package.json`):

```bash
git clone https://github.com/flc1125/mote.git
cd mote
pnpm install --frozen-lockfile
pnpm --filter @mote/cli build
cd apps/cli && npm install -g .
```

Verify:

```bash
mote --help
```

## Local MCP server

Run `mote login` in a terminal. Configure your MCP client to run `mote` with `["mcp"]` as its arguments. The process uses stdio and reads the same configuration and credentials as the CLI. Set any overrides in the client environment. Run `mote mcp --help` for usage. To publish a directory named `mcp`, use `mote ./mcp` or `mote publish mcp`.

## Configuration

Resolution order (highest priority first):

```text
Login API URL: --api > built-in default (https://mote.pub)
Other commands API URL: CLI arguments > environment variables > config file > remembered instance > default
Other settings: CLI arguments > environment variables > config file > defaults
```

`mote login` and `mote auth login` ignore `MOTE_API_URL`, config `apiUrl` and the remembered instance when choosing the login target. Use `--api` to log in to a self-hosted instance. Successful login remembers that target for subsequent commands; environment and config overrides still take precedence when publishing. Login warns when those overrides select a different publishing instance.

| Setting        | CLI argument         | Environment variable         | Config file key             | Default                                     |
| -------------- | -------------------- | ---------------------------- | --------------------------- | ------------------------------------------- |
| API URL        | `--api <url>`        | `MOTE_API_URL`               | `apiUrl`                    | `https://mote.pub`                          |
| Token          | `--token <token>`    | `MOTE_TOKEN`                 | `token`                     | —                                           |
| Auth mode      | `--auth-mode <mode>` | `MOTE_AUTH_MODE`             | `authMode`                  | OAuth profile if present; otherwise `token` |
| Service target | —                    | `MOTE_SERVICE_API_URL`       | `serviceToken.apiUrl`       | —                                           |
| Service ID     | —                    | `MOTE_SERVICE_CLIENT_ID`     | `serviceToken.clientId`     | —                                           |
| Service secret | —                    | `MOTE_SERVICE_CLIENT_SECRET` | `serviceToken.clientSecret` | —                                           |

Config file location: `$XDG_CONFIG_HOME/mote/config.json` (usually `~/.config/mote/config.json`). This example targets your own token-mode instance; replace the host. Production `mote.pub` requires Access authentication:

```json
{
  "apiUrl": "https://mote.example.com",
  "authMode": "token",
  "token": "your-token"
}
```

Recommended permissions: `chmod 600 ~/.config/mote/config.json`. The token is never written to logs, stdout, or error messages.

Use an API **origin**, such as `https://mote.example.com`, without an endpoint path.
Client modes are `token`, `oauth` and `service`. The server-only value `cloudflare-access` is not valid here.

An explicit mode takes precedence. Without one, an OAuth profile selects OAuth even after logout, preventing fallback to an old token.
Defining any service environment variable makes all three service settings come from the environment, replacing the file's service configuration.
Missing environment values are not filled from the file. See [selection rules](authentication.md#configuration-selection).

## Authentication commands

```bash
mote login --api https://mote.example.com --auth-mode oauth
mote auth status --api https://mote.example.com --json
mote auth status --api https://mote.example.com --offline --json
mote auth logout --api https://mote.example.com --json
```

`mote login` is an alias for `mote auth login`. After saving credentials, login remembers the API origin in `auth/default-api.json`.
You can then run `mote README.md` without `--api`, unless environment variables or configuration select another instance.
Explicit auth-mode settings still apply. Using `--api` for one publication does not change the saved default.

### Login steps

Login requires an interactive terminal and rejects `--json`. It displays the full authorization URL and waits; it does not open a browser automatically.

1. Press `o` to open the link, or `c` to copy it. Press `Ctrl+C` to cancel.
2. If opening or copying fails, open the displayed link manually on the same computer as the CLI.
3. Complete browser authorization. Keep the command running until it confirms that credentials have been saved.

Authorization returns to the CLI through a local callback, so the browser must run on the same computer.

```text
Mote · Sign in

Instance  https://mote.example.com

Open this link to authorize:
<full authorization URL>

[o] Open browser   [c] Copy link   [Ctrl+C] Cancel

Waiting for authorization…
```

The terminal reports browser or clipboard actions, verification, credential storage, and finally success or an error.

### Terminal requirements

`--no-browser` selects manual link mode without keyboard actions. Redirected output or `TERM=dumb` also selects manual mode.
In every mode, stdin must be a TTY, meaning an interactive terminal input.

Colors are disabled for redirected output, `TERM=dumb`, or when `NO_COLOR` is set.
URLs are never truncated or manually wrapped, including in narrow terminals.
Use `--json` for machine-readable status or logout results; login does not support this option.

### Credentials and status

`--client-id <public-id>` reuses a registration; keep its exact callback port using `--callback-port <port>`. Default storage is Keychain on verified macOS; `--credential-store file` explicitly opts into private plaintext files. There is no automatic fallback. See [storage and refresh](authentication.md#credential-storage-and-refresh).

Online status verifies identity and may refresh credentials. Offline status reports unverified cached state only (`authenticated: null`).
Human-readable status uses labeled fields. Status JSON contains mode, source, expiry if known, storage and identity, not tokens.

Logout removes the selected target's local OAuth credentials. It retains the default instance and OAuth selection marker.
Logout JSON includes `loggedOut: true` and `remoteRevoked: false`.
Logout does not change static/service credentials or Codex credentials, and does not revoke remote authorization.

## Options

These options apply to publishing. Login, status and logout have separate options described under [Authentication commands](#authentication-commands).

| Option                  | Description                                                                |
| ----------------------- | -------------------------------------------------------------------------- |
| `--json`                | Print the publication receipt as a single JSON object on stdout            |
| `--operation-id <uuid>` | Require [recovery](#recover-a-publication) using a fresh lowercase UUID v4 |
| `--token`               | Publish token (overrides `MOTE_TOKEN`)                                     |
| `--auth-mode`           | Select `token`, `oauth` or `service`; no implicit fallback                 |
| `--api`                 | API base URL (overrides `MOTE_API_URL`)                                    |
| `--link`                | Create a new Markdown document and [link the file](#markdown-versions)     |
| `--share-link`          | Issue a [one-click link](#one-click-share-links) with a password           |
| `--update`              | Replace the Markdown document linked to the file                           |
| `--document <id>`       | Update one verified Markdown ID without changing local links               |
| `--subdomain <name>`    | Request a subdomain on a new Site (mutually exclusive with `--site`)       |
| `--site <site-id>`      | Publish an HTML file or directory to an existing site                      |
| `--no-assets`           | Skip local-image uploads; preserve the original Markdown references        |
| `--verbose`             | Show progress even when stderr is redirected; ignored with `--json`        |
| `-h, --help`            | Show help                                                                  |
| `-v, --version`         | Show version                                                               |

Human output in a terminal (progress and the summary go to stderr; the final result goes to stdout):

```text
Scanning README.md…

Markdown  47.1 KB
Assets    3
Total     1.8 MB

Publishing…
Published:
https://mote.example.com/7Vk3mQ9x2NFaP4Ls
```

The summary appears after scanning and validation, before the upload starts.
The terminal currently labels binary sizes as KB/MB; the limits in this reference
use KiB/MiB to make the byte values explicit.
`Assets` counts local images after content deduplication; remote images are not
included. `Total` is the Markdown plus those image bytes, excluding multipart and
manifest overhead. `--no-assets` shows `0 (skipped)` and a Markdown-only total.

When stderr is not a terminal, progress is hidden by default; use `--verbose` to
include it in logs. Redirecting stdout alone does not hide progress on a terminal's
stderr. `--json` suppresses all progress, including with `--verbose`. Failed scans
print an error without a content summary; failed uploads never print `Published`.

This example shows the `--json` receipt for a Markdown upload without access restrictions or tracking.

```json
{ "id": "7Vk3mQ9x2NFaP4Ls", "url": "https://mote.example.com/7Vk3mQ9x2NFaP4Ls" }
```

Scripting:

```bash
URL=$(mote report.md --json | jq -r .url)
```

## Passwords and expiration

Check `mote --help` and confirm the instance has [enabled protected publishing](deployment.md#publication-access). New Markdown pages and Sites accept the same options. Links have no password or expiration by default.

```sh
mote report.md --password --expires-in 7d
mote ./dist --subdomain weekly --lock-until-set --json
mote report.html --expires-at 2030-01-15T18:00:00+08:00
```

- Choose one password option. `--password` prompts twice without echo. For automation, pipe a single line to `--password-stdin` from a private source. Never put the password in arguments or a URL. Use 1–256 UTF-8 bytes with at least one non-space character and no line breaks.
- `--generate-password` displays a random password once on an interactive terminal. It rejects redirected output and `--json`. `--lock-until-set` blocks all reads until you choose a password in Admin or explicitly allow link access.
- Choose a positive integer with `m`, `h` or `d` for `--expires-in`, or a timestamp including a time zone for `--expires-at`. Either works with or without a password. The returned `access.expiresAt` is UTC or null. A browser remembers verification for up to 24 hours, capped by the sharing deadline.
- Use [owner commands](#manage-existing-links) or Admin to protect existing links, rotate passwords, revoke sessions and renew expired shares. Expiration keeps files and URLs. A Site's main address, alias, previews and files share the policy. Updates with `--site` preserve it and reject access flags.

If the server rejects protection or the response is uncertain, check Admin before trying again. Never retry without the requested restrictions.

## One-click share links

Anyone with the **complete link**, including the part after `#`, can open the current document or live Site without typing the password. They can forward it and use it again. The normal address still prompts for the password in a fresh browser. If you want to send the password separately, share only the normal address and omit `--share-link`.

Check for `--share-link` in `mote --help` and sign in with owner OAuth. This feature needs an enabled HTTPS instance and [publication recovery](#recover-a-publication). The CLI checks both before uploading. These examples create separate publications.

```sh
mote ./dist --generate-password --share-link --expires-in 7d
mote report.md --link --password --share-link --share-link-expires-in 24h
```

The first link follows the Site's seven-day deadline. The second lasts 24 hours and the document has no deadline. `--link` remembers only the Markdown association. Use either `--share-link-expires-in` or `--share-link-expires-at` to set a separate deadline no later than the publication's. With neither deadline, the link stays valid until revoked or the protection changes.

Use `--share-link` only on a new publication with `--password` or `--generate-password`. The CLI shows a newly issued link once in an interactive terminal. It rejects pipes, redirection and `--json` before sending requests. Only the current version and its resources are accessible with this link. Updates, rollbacks, promotions and alias changes preserve it. Drafts and version previews stay outside its scope.

### Manage a one-click link

For a known password-protected publication, choose the relevant command. Both `document "$DOC_ID"` and `site "$SITE_ID"` work with every action.

```sh
mote access share-link show site "$SITE_ID" --json
mote access share-link create document "$DOC_ID" --expires-in 24h
mote access share-link rotate site "$SITE_ID"
mote access share-link revoke site "$SITE_ID"
```

- `show` returns the status, deadline, issue time, revision and available actions. It never returns the secret. Each publication has at most one active link.
- `create` and `rotate` require interactive confirmation. Here `--expires-in` and `--expires-at` apply only to the link. Rotation invalidates the old link and its sessions. Without a new deadline it preserves the previous absolute deadline or continues following the publication.
- If a link leaks, use `revoke`. This invalidates its sessions and leaves password access intact. Scripts can use `--if-revision "$REVISION" --yes --json` after reviewing `show`. Revoking all reader sessions separately keeps the link usable.
- Changing or removing the password, disabling the publication or letting it expire invalidates the link permanently. Extending the deadline before expiry can extend a link that follows the publication.

After an interrupted upload, check the original operation and then `show`. Neither query can recover a password or link. An active status alone cannot confirm an interrupted rotation. Review the current state before replacing a lost link. If you also need a new password, reset it first.

## Manage existing links

On an instance with [owner management](deployment.md#owner-management) enabled, sign in as the owner with OAuth. Check `mote access --help` and `mote site --help`. Managing existing links requires `mote-cli` 0.10.0 or later. Version 0.9.1 supports these settings only at creation. Use the publication receipt's `id` for a document or `siteId` for a Site. Look up a missing ID in Admin. No source files or new deployment are needed.

```sh
mote access show site "$SITE_ID" --json
mote site subdomain check "$SITE_ID" weekly
mote site subdomain set "$SITE_ID" weekly
mote site subdomain remove "$SITE_ID"
```

`check` does not reserve the name. `set` binds or replaces it in one change. On rename or removal the old custom URL stops working and the name stays reserved for this Site. The original URL and content version stay the same.

Choose one operation below. Each accepts either `document "$DOC_ID"` or `site "$SITE_ID"`.

```sh
mote access show document "$DOC_ID"
mote access password set document "$DOC_ID"
mote access password set site "$SITE_ID" --generate-password
mote access password set document "$DOC_ID" --lock-until-set
mote access sessions revoke site "$SITE_ID"
mote access password remove document "$DOC_ID"
mote access expiry set site "$SITE_ID" --expires-in 7d
mote access expiry set document "$DOC_ID" --expires-at 2030-01-15T18:00:00+08:00
mote access expiry clear site "$SITE_ID"
```

- Password setup prompts twice without echo. Automation can supply one line privately with `--password-stdin`. Generated passwords appear once on an interactive terminal and cannot be redirected or used with `--json`. Locking blocks readers until setup and cannot replace an existing password.
- Resetting the password invalidates reader sessions. Revoking sessions keeps the password. Removing the password permits link access when active and unexpired.
- Relative deadlines start when the server saves the change. To extend a future deadline by seven days, add seven days to the recorded date and send the result with `--expires-at`. Renewing or clearing a deadline can reopen access. Check `state`, `expired` and `access.mode` together.

Interactive changes show the current settings and ask for confirmation. For automation, read `revision` with `show --json` first. Every non-interactive write, including `--json` and `--password-stdin`, requires both flags below. Here the last confirmed revision was 12.

```sh
mote access expiry set site "$SITE_ID" --expires-in 7d --if-revision 12 --yes --json
```

Use the revision returned by each successful write, even when `changed` is false. On a conflict or an uncertain response, stop and read the settings again before deciding whether to retry. You cannot recover a generated password by reading settings. Use Admin if the server lacks management support. To publish a directory named `access` or `site`, use an explicit path such as `mote ./site`.

## Local Site checks and project links

These commands are available in `mote-cli` 0.10.0 and later. Check `mote site --help` on your installed client. They do not log in, upload files, contact the instance or change a live Site.

### Check a static build

```sh
mote site check ./dist --json
mote site check ./page.html
```

Check exactly what you plan to publish. A single HTML file becomes `index.html` by itself, even if sibling assets exist on disk. For a directory the checker uses the actual bundle, including its entry requirement, exclusions and upload limits. It inspects all HTML and CSS files, including nested pages, `srcset` candidates, inline styles, `url()` and `@import`. Paths are case sensitive. `/help/` maps to `help/index.html` while `/help` needs an exact match.

| Exit | Meaning                                                                                                 |
| ---- | ------------------------------------------------------------------------------------------------------- |
| 0    | `ok: true`. Review any warnings about excluded files, external resources or unresolved references.      |
| 1    | `ok: false`. Fix the bundle, missing pages or assets, path casing or development URLs before uploading. |
| 2    | Invalid arguments or an interrupted check. Inspect `error` and run the check again.                     |

`--json` prints a single report on stdout. Inspect `issues` by severity and code. Paths are relative to the bundle. `BUNDLE_INVALID` can include a reason such as `MISSING_ENTRY` or `SIZE_LIMIT`. Counts can be null when packaging failed. `CHECK_LIMIT` blocks an incomplete scan after 50,000 references or 200 distinct reference issues. `externalLinks` counts outgoing links separately from `externalResources`. The checker never fetches remote URLs or executes scripts. `coverage.runtime` stays false. Use a browser for dynamic imports, API calls, navigation and interactions. Recheck after changing the files. The normal publish command still performs its own bundle validation.

### Remember a Site for this project

Use one project root per Site. The default is the current directory. Pass `--project <root>` to select another root. There is no parent lookup. Use the same independently configured API as the publication, with `--api <origin>` if needed.

```sh
# After a confirmed publication, use the Site ID from its receipt
mote site link "$SITE_ID" --directory dist --json
mote site status --json
```

`link` stores the local association only. Use a relative output directory without symlinks or parent traversal. Reserve `.` for a dedicated static root. Repeating a confirmed association returns `changed: false`. To replace a different association, verify the old target and explicitly run `mote site unlink --if-site "$SITE_ID" --json` first. This leaves the live site, custom name and access policy intact.

- `unlinked` means there is no project record. `unverified` means this profile cannot confirm the record. This includes older confirmations based on the path alone, copied or moved projects, a replacement directory at the same path and edited records. Verify the Site ID and instance against the original receipt before running `mote site link` again. A status check never renews a confirmation.
- For `linked`, check `link.api`, `link.siteId` and `link.directory`. If `directoryExists` is false, rebuild the missing output. A saved association grants no permissions. An agent using it to recover a target must read current owner settings with `mote access show site "$SITE_ID" --json` before updating. If that read fails, stop automatic target selection.
- **Only an explicit `mote ./dist --site "$SITE_ID" --json` updates the Site.** `mote ./dist` still creates another Site. Neither command saves or replaces the association. If publication succeeds but linking fails, keep the receipt and repair only the link.

Keep `.mote/site.json` private. Its four fields are `schemaVersion`, API origin, Site ID and relative directory. A separate local confirmation under the Mote configuration directory binds those values to this project root. Mote checks Git tracking and ignore rules and writes a local `.mote/.gitignore` only when creating the metadata directory. If Git reports a conflict, resolve tracking or ignore rules before continuing. Do not commit the record or use its API value to switch accounts. An invalid record or an instance mismatch stops the operation.

## Private Site drafts

On an instance with [draft support enabled](deployment.md#private-site-drafts), sign in with owner OAuth. Use `mote-cli` 0.10.0 or later and check `mote site --help` for the draft commands. Start with a verified Site ID and review the complete output directory, including scripts and external requests.

```sh
mote site check ./dist --json
mote ./dist --site "$SITE_ID" --draft --json
mote site drafts "$SITE_ID" --json
```

Saving uploads one snapshot to an existing active Site. Readers still see `liveVersion`. Open the returned Admin `previewUrl` as the owner and approve the preview. If login loses the selection, open the draft in the Site details. Preview access lasts up to 15 minutes. A single HTML file also works, but promoting it replaces the entire Site with that page. Markdown, new Sites, subdomains and access options cannot be combined with `--draft`.

The list shows up to 20 drafts, newest version first. Use `--before <nextBefore>` for older pages. Choose the version you reviewed. For example, if that version is 5, run `mote site promote "$SITE_ID" --version 5`. To permanently remove an unpublished version instead, run `mote site discard "$SITE_ID" --version 5`. The two commands prompt for confirmation. Automation must also pass `--if-revision <revision> --yes --json` with the reviewed list revision. The CLI resolves the deployment ID at that revision and sends no files.

Promotion keeps the original address, alias, password and expiration. Expired and pending shares remain unreadable. A live update, rollback or promotion makes previous drafts stale, even after a rollback to their base version. Review the current content before saving a new draft. If a receipt is lost, [query the operation](#recover-a-publication) or check the draft list and Admin history if untracked. Continue pending file cleanup in Admin.

## Recover a publication

On [enabled instances](deployment.md#publication-recovery), `mote-cli` 0.10.0 and later track new Markdown documents, new Sites, Site updates, private draft saves and promotions. Starting in 0.11.0, [Markdown updates and rollbacks](#markdown-versions) always require tracking. The CLI records a private operation ID before sending each write. Check `mote operation --help` for lookup commands. Automation can allocate and save its own lowercase UUID v4 and require tracking with `--operation-id "$OPERATION_ID"`. Use a different ID for every action, including saving and promoting the same draft.

If the response disappears, stop writing. List local records or go straight to the second command if you already know the ID.

```sh
mote operation pending --json
mote operation status "$OPERATION_ID" --json
```

Use the original login and instance, adding `--api "$API_ORIGIN"` for a self-hosted target. The local list needs no login or network. Each record in the private configuration directory contains an ID, instance, action, creation time and, where applicable, project and target digests. The CLI records the working directory at submission unless you pass `--project <root>`. Use that same root to filter `pending`. If the record is missing, omit the filter to include untagged local MCP submissions. An empty list cannot confirm failure. Never assume the newest entry is yours.

| Status exit code | Meaning                        | Next step                                                                                                        |
| ---------------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| 0                | `committed`                    | Check the original `receipt` and the separate `current` state. A withdrawn receipt has `receiptAvailable: false` |
| 1                | `failed`                       | Confirmed uncommitted. Resolve the cause and recheck authorization before starting a new operation               |
| 2                | Invalid input or query failure | Check the ID, instance, login and service availability. Keep the original record                                 |
| 3                | `pending` or `unknown`         | Wait on pending work. If unknown, keep the ID and ask the owner to investigate. Never resubmit automatically     |

For example, `receipt.version: 5` with `current.liveVersion: 6` means your operation committed version 5 and the Site now serves version 6. Check current access before sharing. A generated password appears only in the initial permitted response. If lost, ask the owner to reset it separately. A recovered creation can be [linked locally](#remember-a-site-for-this-project) after verifying the original project and ID. A recovered draft still requires explicit approval to go live.

Terminal results are queryable for 30 days. Confirmed records leave the pending list. `mote operation forget "$OPERATION_ID" --yes` removes only the local record. It cannot cancel a pending write or free the ID for reuse. Keep IDs out of URLs, source control and shared logs.

On a known legacy instance or with recovery off, ordinary uploads without an operation ID can proceed untracked. The terminal warns and the success JSON has no `operationId`. A request for a one-click link at creation, an explicit ID, read-only recovery or an inconclusive capability check prevents fallback.

## Static sites

Use a managed instance with Site publishing enabled. Omit `--site` to create a site with a random hostname and version 1. To keep that URL, use the `siteId` from the first result with `--site` on subsequent uploads.

```bash
mote report.html
mote ./dist --site "$SITE_ID" --verbose
```

Each update replaces the entire site. A file omitted from the new snapshot returns 404 at the live URL. Existing previews stay pinned to their original files. Limits apply to each upload independently.

Any authorized publisher in the same space can update the site. The ID alone grants no write access. An invalid or unavailable target fails without creating another site. Markdown rejects `--site`. If another change wins during the upload, the API returns 409. Check the current version before publishing again. The CLI never retries an upload automatically.

A single `.html` or `.htm` file becomes `index.html`. The CLI uploads just that file. For local styles, scripts or other assets, publish a built directory with `index.html` at its root. Paths are preserved. A request for `/guide/` reads `guide/index.html`. Missing paths return 404.

- Review the directory before publishing. By default anyone with the URL can read the files and run the page's JavaScript. The CLI skips hidden files, dependency directories, source maps and common credential filenames. These checks cannot detect secrets embedded in your files.
- The CLI accepts HTML, CSS, JS/MJS, JSON, PNG, JPEG, WebP, GIF, AVIF and WOFF/WOFF2. It rejects symlinks, SVG and other unsupported files. Each file can be up to 10 MiB. The entire directory can contain up to 20 MiB and 200 files, counting the entry and each path separately.
- Progress includes the file count, total size and excluded paths. Use `--json` for `siteId`, `url`, `deploymentId`, `version` and optional `customUrl`. The `--no-assets` option applies only to Markdown.

Build with `pnpm --filter @mote/cli build` and substitute `node apps/cli/dist/cli.js` for `mote` to run the checked-out version. A [Site MCP tool](mcp.md#publishing-a-site) can use the CLI's `siteId` and vice versa. A preview ID or `deploymentId` cannot identify the target site.

### Custom subdomains

Check `mote --help` for `--subdomain` and confirm the instance has [enabled subdomains](deployment.md#site-subdomains). To publish a new weekly report with a memorable address, run `mote ./dist --subdomain weekly --json`. A single HTML file works too. Share `customUrl` when present. Keep the original `url` and the returned `siteId` for automation. After rebuilding the report, run `mote ./dist --site "$SITE_ID"` with the saved ID. Both addresses now serve the new version.

- Supply a single label of 3–63 ASCII letters, digits or hyphens. Letters fold to lowercase. Start and end with a letter or digit. System names, `v-`, `xn--` and names matching a random Site ID are reserved. Short names are easy to guess. Both URLs follow the same access settings.
- Use the publishing flag `--subdomain` only on creation. A conflict never updates another Site or silently creates an unnamed Site. If the result is uncertain, check Admin before trying again.
- In Admin, the owner can search by label or URL and bind, rename or remove the one optional subdomain. An old name returns 404 and remains reserved for that Site. Deletion retires all names. Each host has its own browser storage. Relative links work on either host.

## How assets are handled

The CLI parses the Markdown **abstract syntax tree (AST)** and collects local image references — inline (`![a](./a.png)`), reference-style (`![a][img]`), shortcut (`![img]`), and images nested in links. An HTML tokenizer also collects `img src`, `img srcset` and `source srcset`, including images inside `picture` and `details`.

Paths resolve relative to the Markdown file's directory. Unicode, spaces and percent-encoded references are supported. Recognized front matter and mathematical source do not contribute image references. See [Markdown compatibility](markdown.md#images-and-html).

Each referenced file must exist, be a regular file and have a supported MIME type detected **by magic bytes**. Images are hashed and **deduplicated by content**: the same image under different names uploads once, with every reference spelling recorded. The resulting bundle is checked against size and count limits before upload.

- Remote HTTP(S) URLs are retained, not downloaded or bundled
- Only files actually referenced are read — directories are never scanned
- Unsupported formats (SVG, etc.) fail with a clear error
- The public asset URL never contains the original file name

`--no-assets` skips local image collection and upload but does not remove or replace image references. Those local images generally will not resolve for online readers; use remote HTTP(S) images or upload the local assets when readers need them. Links to other local Markdown files do not publish those files.

Upload limits use binary units: Markdown ≤ 2 MiB, each image ≤ 10 MiB, the bundle ≤ 20 MiB and at most 50 uploaded assets. The count is after CLI deduplication; remote images do not count. Byte values and server errors are defined in the [publish protocol](protocol.md#大小与数量限额).

Publishing prepares authentication before reading the input bundle. It never opens a browser.
A successful Markdown upload with `--json` writes one object to stdout. It includes `id` and `url`, plus `access` for restricted shares and `operationId` for [tracked uploads](#recover-a-publication).
Failures use stderr and exit code 1. Do not automatically retry unknown publication outcomes.

## Troubleshooting

| Error                             | Cause / fix                                                                                         |
| --------------------------------- | --------------------------------------------------------------------------------------------------- |
| `no publish token configured`     | In token mode, configure the instance's token. For Access, select OAuth or service mode; see below. |
| `asset not found: <path>`         | A referenced image does not exist; fix the relative path                                            |
| `unsupported image type`          | SVG or non-image referenced; convert to png/webp                                                    |
| `markdown is … bytes, limit is …` | Markdown over 2 MiB — split the document                                                            |
| `UNAUTHORIZED`                    | Credentials were rejected. Check the instance and selected auth mode; see below.                    |
| `publish failed: HTTP 413`        | A request size or asset count exceeds a limit; see [upload limits](protocol.md#大小与数量限额).     |

The table quotes message prefixes; the CLI may append more text.
REST error codes such as `BUNDLE_TOO_LARGE` belong to the [server protocol](protocol.md#错误), not the CLI's displayed messages.

### Authentication failures

- **Token mode:** check the instance's `MOTE_TOKEN`, `--token` or config `token` without printing the value.
- **OAuth mode:** run `mote auth login --api <your-instance-origin> --auth-mode oauth` for the same instance.
- **Service mode:** check the Client ID, Client Secret, matching instance origin and the application's Service Auth policy.

For more specific authentication errors:

- **Login required / refresh pending**: explicitly run `mote auth login --api <your-instance-origin> --auth-mode oauth` for the same API. Do not delete metadata to reactivate an old token.
- **Service mode requires matching variables**: set all three service variables, explicitly select `service`, and match the API origin. Do not paste secrets into bug reports.
- **Keyring or permissions error**: fix the system credential store or use an explicitly chosen private file backend after logout; no silent fallback is performed.
- **Callback mismatch / port occupied**: reuse the exact registered URI and available fixed port, or register a new client. Start a fresh login instead of replaying a previous code.
- **Online status on an older server**: `/api/auth/session` requires the matching server implementation; a failure is not evidence that an older static-token publisher is broken.

### Unknown publication outcome

A timeout or server error can occur after the write commits. [Check the operation](#recover-a-publication) before doing anything else. For an untracked request, keep any trusted receipt and ask the administrator to check the instance and request time. A Site's current version alone cannot identify an earlier write. Never retry automatically. A second upload could create a duplicate document or replace someone else's work.

Do not include credentials, operation IDs or private URLs in shared logs or bug reports. `mote auth status` only checks authentication.

## Markdown versions

Use `mote-cli` 0.11.0 or later and check `mote doc --help`. Online history requires owner OAuth on a [version-enabled instance](deployment.md#markdown-versions). Updates and rollbacks also require writable management and publication recovery. Plain `mote report.md` always creates an independent URL, even for a linked file.

```sh
# Create and link once
mote report.md --link

# In a later session, after reviewing the current version and your edits
mote doc status report.md
mote doc versions report.md
mote report.md --update

# Review history, then switch the original link back without changing local files
mote doc versions report.md --json
mote doc rollback report.md --version 1
```

For an existing URL, verify the ID in Admin or the original receipt and run `mote doc link report.md "$DOC_ID"`. Use `mote doc list` to see local associations. `mote doc unlink report.md --if-document "$DOC_ID"` removes just that association. After a rename, unlink the old path and link the new one. These commands are offline. One private `.mote/documents.json` per project stores one API origin and relative paths mapped to document IDs. Keep it outside Git. It can coexist with `.mote/site.json`. The project root defaults to the working directory. Use `--project <root>` to select another root. Verify copied or edited records independently before relinking.

For older history, pass `--before` with the `nextBefore` value from the previous page. Stop when it is `null`.

For a one-time replacement use `mote report.md --document "$DOC_ID"`. For history or rollback without a file, replace the path with `--document "$DOC_ID"`. Commands support `--json`. In scripts read `revision` using `mote doc versions report.md --json` when reviewing the current content. Pass that exact number with `--if-revision "$REVISION" --yes` to update or roll back. A stale revision stops the write. Review the changes again before continuing.

Each update replaces the full Markdown and uploaded images for existing readers. Existing passwords, sessions and deadlines stay in effect. An old image URL works only while its version is current. External resources can change independently. Admin provides private history previews and deletion of noncurrent versions. Rollback changes the current pointer. The next update uses a new version number above all previous versions.

If publishing succeeded but linking failed, save the receipt and run only `mote doc link`. For an uncertain result use [publication recovery](#recover-a-publication). Never replay the upload automatically.
