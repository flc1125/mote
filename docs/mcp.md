# Mote MCP Guide

Mote offers remote and local MCP integrations. Both publish Markdown. Site-enabled instances can also accept standalone HTML.
Local MCP reuses the CLI publishing pipeline. Remote MCP reuses the API Worker's validation and storage pipeline.

For [Markdown updates and rollback](#markdown-versions), use `mote-cli` 0.11.0 or later locally. Remote MCP follows the deployed API. Check `tools/list` with owner OAuth on the target instance.

|          | Remote MCP                                            | Local MCP (stdio)                                            |
| -------- | ----------------------------------------------------- | ------------------------------------------------------------ |
| Endpoint | `POST https://mote.pub/api/mcp`                       | `mote mcp` process (stdio)                                   |
| Markdown | `publish_markdown`                                    | `publish_markdown`, `publish_markdown_file`                  |
| Site     | `publish_html` when enabled                           | `publish_html`, `publish_html_file`, `publish_site`          |
| Auth     | OAuth for Access; static Bearer for token deployments | Mote CLI OAuth store, explicit service mode, or static token |
| Verified | Codex 0.153.4 app-server on macOS                     | Actual stdio process on macOS                                |

Production `mote.pub` uses Access. Client/platform verification is listed above; [authentication](authentication.md) covers setup, credential storage and validation limits.

## Local Site tools

These four tools run locally without login or upload in `mote-cli` 0.10.0 and later. Restart `mote mcp` after upgrading and check `tools/list`. The remote server never accepts project paths.

| Tool               | Required arguments                                                 | Result                                                                                           |
| ------------------ | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `check_site_files` | Absolute `path` to one HTML file or a static build directory       | The [offline check report](cli.md#check-a-static-build) in `structuredContent`                   |
| `get_site_link`    | Absolute `projectRoot`                                             | Local `status`, plus `link` and `directoryExists` when linked                                    |
| `link_site`        | Absolute `projectRoot`, verified `siteId` and relative `directory` | Save the association for the configured instance. A conflicting association stops the operation. |
| `unlink_site`      | Absolute `projectRoot` and expected `ifSiteId`                     | Remove only the matching local record. Both writes return `changed`.                             |

A completed check can return `ok: false` without an MCP error. Inspect `issues` and stop before uploading. A tool error means the check could not complete. A passing check covers the static snapshot only. It does not execute JavaScript, fetch dependencies or validate interactions.

For a recurring project, link the directory only after confirming the publication receipt. In a later session, use a `linked` result as a candidate for an explicitly requested update. Match the configured API and verify the Site with `get_publication_settings` before passing its ID to `publish_site`. Stop if verification fails or the directory is missing. For `unlinked` or `unverified`, obtain the ID independently from the owner or a trusted receipt. Keep project records and IDs private. See [project links](cli.md#remember-a-site-for-this-project).

## Publishing a site

When the tool advertises `subdomain` and the instance allows it, request a name on creation only. For example, call `publish_html` with `{"html":"<h1>Report</h1>","subdomain":"weekly"}`. Local `publish_html_file` and `publish_site` also accept this argument with `path`. Never combine it with `siteId`. To update, supply only the verified `siteId` with the content or path. A subdomain does not identify an update target. If a name is unavailable, stop and ask for a different name.

Check `tools/list` on the target instance. The remote API advertises `publish_html` only with managed storage and a matching Site domain. The local server registers five publishing tools and their protected creation variants. Its Site calls also require an enabled API.

| Tool                        | Input                       | Resulting snapshot                           |
| --------------------------- | --------------------------- | -------------------------------------------- |
| `publish_html`              | `html` string               | Just `index.html`, with scripts enabled      |
| `publish_html_file` (local) | `path` to one HTML file     | Just `index.html`, without sibling files     |
| `publish_site` (local)      | `path` to a build directory | All supported files with a root `index.html` |

The three tools above accept an optional `siteId`. Omit it to create a site. The [protected creation tools](#protected-creation) only create new sites and reject `siteId`. For example, send these arguments to `publish_html` to create a site with default link access.

```json
{ "html": "<!doctype html><h1>First version</h1>" }
```

For local paths, clients requesting progress receive file count, total bytes and excluded relative paths before upload. The first text result is the URL. When files were skipped, a second text item lists their relative paths. Read `siteId`, `url`, `deploymentId`, `version` and optional `customUrl` from `structuredContent`. The first text item prefers `customUrl` when bound. Treat URLs and identifiers as private. For an update, put `siteId` inside `params.arguments` alongside `html` or `path`. Putting it beside `arguments` is invalid. This complete request uses the local server and a build directory. Replace the placeholder with the ID from the first result.

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "publish_site",
    "arguments": { "path": "/absolute/path/to/dist", "siteId": "<returned siteId>" }
  }
}
```

Updates preserve the fixed URL and replace **every file**. Publishing just HTML to an existing site drops all other paths from the live version. Different authorized publishers in the same space can continue a deployment. Publishing grants no list, rollback or deletion rights. Check the current version after a conflict or unknown outcome. Never retry by dropping the ID.

Limits per snapshot are 10 MiB per file, 20 MiB total and 200 files including the entry. Count UTF-8 bytes after JSON decoding. Remote calls never read local paths. See the [wire protocol](protocol.md#mcp-发布) for transport and tool errors.

## Private Site drafts

Use these tools only for an existing Site with owner authorization. Check `tools/list` on the chosen server. Remote availability follows the current owner and instance settings. Local tool registration alone does not grant access. Ordinary publish tools always publish immediately.

| Tool                           | Arguments                                       | Effect                                                       |
| ------------------------------ | ----------------------------------------------- | ------------------------------------------------------------ |
| `save_html_draft`              | `siteId`, `html`                                | Save a self-contained page after explicit approval to upload |
| `save_site_draft` (local only) | `siteId`, absolute `path`                       | Save one HTML file or a complete build directory             |
| `list_site_drafts`             | `siteId`, optional `before`                     | Read `items`, `liveVersion`, `revision` and `nextBefore`     |
| `promote_site_draft`           | `siteId`, `deploymentId`, `version`, `revision` | Replace the entire live snapshot with the reviewed draft     |
| `discard_site_draft`           | Same fields plus matching `confirmDeploymentId` | Withdraw the draft and start file cleanup                    |

A save returns `structuredContent.status = "draft"` and an owner-only `previewUrl`. Share it only with the owner. Wait for explicit approval before promotion or discard. Check the selected item's `actions`, live version, addresses and access restrictions. For example, these `tools/call` parameters promote a reviewed draft at revision 13. Replace both sample IDs and both numbers with verified values.

```json
{
  "name": "promote_site_draft",
  "arguments": {
    "siteId": "aaaaaaaaaaaaaaaaaaaa",
    "deploymentId": "bbbbbbbbbbbbbbbbbbbb",
    "version": 5,
    "revision": 13
  }
}
```

Verify the deployment ID and `status: "live"` before giving readers the returned URL. A discard receipt can indicate `cleanupPending: true`. Resume cleanup in Admin. See [CLI workflow](cli.md#private-site-drafts) for stale drafts and lost receipts.

## Publication recovery

On [enabled instances](deployment.md#publication-recovery), use `tools/list` to verify that the chosen write tool accepts `operationId` and that `get_publication_operation` is available. Tracking covers new publications, Markdown and Site updates, Markdown rollback, draft saves and promotions. Local tool registration alone does not prove that a server supports tracking.

1. Generate a fresh lowercase UUID v4 or call `new_publication_operation_id` with `{}`. The latter only generates an ID. Save it in private task state before the write, especially on remote MCP.
2. Supply it in `params.arguments.operationId`. Leave the JSON-RPC request ID and progress token separate. A successful tracked write echoes the ID. Never send the same write twice.
3. If interrupted, call the following tool with the original account and the saved ID. The value below is fictional.

```json
{
  "name": "get_publication_operation",
  "arguments": { "operationId": "e22a7830-463b-4907-84a3-688966042044" }
}
```

Read `structuredContent.status` even when the tool succeeds. [Interpret the result](cli.md#recover-a-publication) before continuing. A committed draft save does not authorize promotion. Generated passwords cannot be recovered. Treat `unknown`, query failures and mismatched receipts as unresolved. Markdown updates and rollbacks require an operation ID on both servers. New publications with one-click links also require tracking. Ordinary remote publications can omit the ID and remain untracked.

Local MCP shares the CLI's pending records. For ordinary writes, omit `operationId` to let the client track automatically when supported. If the instance explicitly reports recovery is off, the client can publish without tracking. An explicit ID requires tracking. A read-only response or failed capability check stops the write.

When supported by the local tool, pass the same optional absolute `projectRoot` on publication, draft save, or promotion and on subsequent `list_pending_publication_operations` calls. This also works for inline Markdown and HTML. For example, when publishing `/project/dist`, use `"/project"` as the root on both calls. The root only filters local records and never selects an update target. Remote MCP does not accept it.

If a filtered lookup misses the operation, call `list_pending_publication_operations` with `{}` to include untagged records in the same local profile and instance. Match the original task and ID before querying. An empty list cannot establish failure.

## Protected creation

Check `tools/list` for the corresponding `_with_access` tool. Remote MCP can offer `publish_markdown_with_access` and `publish_html_with_access`. Local MCP also provides `publish_markdown_file_with_access`, `publish_html_file_with_access` and `publish_site_with_access`. The target instance must support protected publishing. Use the regular tool's creation arguments plus a required `access` object. For example, to upload a site that stays locked until the owner sets a password, call `publish_site_with_access` with these arguments.

```json
{
  "path": "/project/dist",
  "subdomain": "weekly",
  "access": { "passwordMode": "pending", "expiresIn": "7d" }
}
```

This example requests the optional name `weekly` on an instance with subdomains enabled. The seven days start at publication, even while the site is locked. Check `structuredContent.access.mode` and `access.expiresAt` before sharing the URL.

| Requested `passwordMode` | Returned `access.mode` | Reader access                                                                |
| ------------------------ | ---------------------- | ---------------------------------------------------------------------------- |
| `none`                   | `link`                 | Anyone with the link until the required deadline                             |
| `pending`                | `pending`              | Locked until the owner sets a password in Admin or enables link access       |
| `generate`               | `password`             | Requires the password returned once in `structuredContent.generatedPassword` |

Only request `generate` with explicit permission. Tool history may retain the result. Never pass a password to MCP. Choose at most one of `expiresIn` and `expiresAt`. Report the confirmed mode and deadline with the URL. If support is missing or results are unclear, stop and check Admin. Never fall back to public creation. Update a Site through its regular tool and `siteId` to keep the current policy.

## One-click share links

A complete link lets anyone read the current document or live Site without entering a password. It can be forwarded and reused. Never open it automatically, shorten it, or include it in logs or verification reports. A fresh browser opening the normal URL still needs the password.

### New publication

Check the target tool's input and output fields in `tools/list`, the owner's OAuth identity and [recovery support](#publication-recovery). The local client checks the instance's share-link and recovery capabilities before upload. Explain that chat and tool history may retain **both** the generated password and the complete link. With explicit permission for both, use one protected creation call. For example, the following arguments publish a seven-day Markdown document with a one-day link. Replace the example operation ID with a fresh private UUID v4.

```json
{
  "markdown": "# Weekly report",
  "operationId": "e22a7830-463b-4907-84a3-688966042044",
  "access": {
    "passwordMode": "generate",
    "expiresIn": "7d",
    "shareLink": true,
    "shareLinkExpiresIn": "24h"
  }
}
```

The same `access` object works with the other [protected creation tools](#protected-creation). Only `generate` supports `shareLink: true` over MCP. For password-only requests, omit all share-link fields. If the owner wants to keep the password private, have them set it privately before issuing a link for the existing publication.

By default the link follows the publication deadline. Choose at most one of `shareLinkExpiresIn` and `shareLinkExpiresAt` for an independent deadline no later than the publication's. A reader session lasts at most 24 hours, capped by both deadlines. A link without a deadline stays valid until revocation or a change in protection.

Verify the echoed operation ID, target, original URL and any `customUrl` in `structuredContent`. Check `access.mode` is `password`, `access.expiresAt` matches the publication deadline, and `shareLinkExpiresAt` matches the effective link deadline. Both times are UTC or `null`. The `shareUrl` must be the exact HTTPS instance origin followed by `/s#` and 64 lowercase hexadecimal characters. Return it once on its own line, then give the normal URL and the authorized `generatedPassword` separately. Tool text summaries omit both secrets.

### Existing publication

Use [owner management](#manage-existing-links) to verify the target. Call `get_share_link_status` with `kind` and `id` and review `status`, `actions`, `revision`, `issuedAt`, `followsPublication` and effective `expiresAt`. Each publication supports one active link. All writes take the reviewed revision, kind and ID. They require no upload or existing password.

| Tool                | Requirements and effect                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `create_share_link` | Requires password protection, no active link and `allowShareLinkInChat: true`.                            |
| `rotate_share_link` | Requires an active link and `allowShareLinkInChat: true`. Invalidates the previous link and its sessions. |
| `revoke_share_link` | Invalidates the link and its sessions while preserving the password and separate password sessions.       |

Only creation and rotation return `structuredContent.shareUrl`. Each accepts one optional `expiresIn` or `expiresAt` for the link. Rotation without a new deadline preserves the previous absolute deadline or continues following the publication. Check the returned kind, ID, revision, status and deadline. Resetting or removing the password, disabling the publication or reaching publication expiry invalidates the link permanently. Revoking all reader sessions alone leaves it usable.

After a lost upload response, query the original operation and then the link status. Neither lookup can recover the credentials. An active status cannot prove an interrupted rotation succeeded. Never republish, rotate or revoke automatically. Reset a lost password first if needed, then obtain approval for a replacement link.

## Manage existing links

These tools operate on one known ID without sending content. The remote server lists tools for the current identity and enabled features. Local stdio registers the management tools and checks the instance on every call. Both require [owner management](deployment.md#owner-management) and the designated owner's OAuth login. Publishing credentials alone cannot manage links.

Start with `get_publication_settings`. Use `kind` (`document` or `site`) and the publication receipt's `id` or `siteId` as `id`. Only subdomain tools use `siteId` directly. Every write requires the last confirmed `revision`, separate from the content version.

| Tool                          | Arguments besides the revision for writes            | Effect                                                             |
| ----------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------ |
| `get_publication_settings`    | `kind`, `id`                                         | Read the current address, settings, revision and available actions |
| `check_site_subdomain`        | `siteId`, `subdomain`                                | Check without reserving                                            |
| `set_site_subdomain`          | `siteId`, `subdomain`                                | Bind or rename in one change                                       |
| `remove_site_subdomain`       | `siteId`                                             | Detach the name and keep the original URL                          |
| `set_publication_password`    | `kind`, `id`, `passwordMode`, consent for generation | Lock pending setup or generate a new password                      |
| `remove_publication_password` | `kind`, `id`                                         | Permit link access subject to state and expiry                     |
| `revoke_publication_sessions` | `kind`, `id`                                         | End sessions and keep the password and one-click link valid        |
| `set_publication_expiry`      | `kind`, `id`, either `expiresIn` or `expiresAt`      | Set a new deadline, potentially reopening an expired share         |
| `clear_publication_expiry`    | `kind`, `id`                                         | Remove the deadline                                                |

For example, if the user asked to rename a Site and the settings returned revision 12, send these `tools/call` parameters.

```json
{
  "name": "set_site_subdomain",
  "arguments": { "siteId": "aaaaaaaaaaaaaaaaaaaa", "subdomain": "weekly", "revision": 12 }
}
```

Check `structuredContent` for the confirmed URL (`customUrl` if present, otherwise `url`), `state`, `expired` and `access`. The previous alias stops working. Apply protection before making a link easier to discover or renewing it. Use the returned revision for each subsequent change. A no-op has `changed: false`. On conflict, timeout or an unrecognized receipt, stop and read the settings again. Never replay a write automatically.

For a link without a password, `passwordMode: "pending"` blocks reading until private setup in the CLI or Admin. Only use `passwordMode: "generate"` with explicit permission to expose the result in chat and tool history. Pass `allowPasswordInChat: true` in that case. The new password appears once in `structuredContent.generatedPassword`. A later read cannot recover it or confirm which password is active. Never send a custom password through MCP.

## Remote MCP

The Streamable HTTP endpoint is **stateless**: it has no MCP sessions or SSE stream.
It accepts `initialize`, `tools/list` and `tools/call` over POST. Authenticated GET requests return 405; notifications return 202.

Authentication runs before protocol handling, so anonymous requests to protected paths fail first.
OAuth authorization sessions belong to Access, not the MCP Worker.

### Tool: `publish_markdown`

| Parameter     | Type    | Required | Description                                                    |
| ------------- | ------- | -------- | -------------------------------------------------------------- |
| `markdown`    | string  | ✅       | Markdown content (≤ 2 MiB of UTF-8 bytes; remote images only)  |
| `name`        | string  | no       | Logical file name (default `document.md`)                      |
| `documentId`  | string  | update   | Verified target ID from [document history](#markdown-versions) |
| `revision`    | integer | update   | Reviewed revision of the target document                       |
| `operationId` | string  | update   | Fresh UUID v4. Also supply it to track a remote creation       |
| `projectRoot` | string  | no       | Local MCP only, absolute root for pending records              |

Creation returns `{ id, url }` plus `operationId` for a tracked publication. An update also returns `previousVersion`, `version`, `revision` and `access`.

### Codex

For an **Access-enabled** instance, remove `bearer_token_env_var` and any static Authorization headers from the server entry.
Configure the existing public client and exact registered callback. All values below are placeholders:

```toml
[mcp_servers.mote]
url = "https://mote.example.com/api/mcp"

[mcp_servers.mote.oauth]
client_id = "<registered-public-client-id>"
callback_url = "http://localhost:65432/callback/<server-specific-callback-id>"
callback_port = 65432
```

```bash
codex mcp login mote
```

Get the actual callback from your Codex setup; do not invent or copy another server's callback ID. Match both the registered URI and listening port. Use the MCP endpoint (including `/api/mcp`) as the OAuth resource. This configuration uses a pre-registered public client; do not add a duplicate `oauth_resource` override. Follow the [official Codex callback guidance](https://learn.chatgpt.com/zh-Hans/docs/extend/mcp).

Codex stores its own tokens; Mote CLI/stdio must not read or copy them.
Use `codex mcp logout mote` to remove that MCP login. This does not log out the Codex account or revoke Access grants.

Verify login, tool discovery, publishing and anonymous reading against your own instance.
Use a non-sensitive document. Ordinary publication creates a new link. Owners can manage existing links in Admin.

<a id="static-token-deployments-legacy"></a>

### Static-token deployments

Token mode remains available for self-hosted instances. Production `mote.pub` does not accept static tokens.
The following is a configuration example, not a compatibility claim for every client.
Protect files containing credentials and never commit real header values.

```json
{
  "mcpServers": {
    "mote": {
      "type": "http",
      "url": "https://mote.example.com/api/mcp",
      "headers": { "Authorization": "Bearer <your-token>" }
    }
  }
}
```

For Codex, replace the example host with your own token-mode instance:

```bash
codex mcp add mote --url https://mote.example.com/api/mcp --bearer-token-env-var MOTE_TOKEN
```

This reads the token from `MOTE_TOKEN` instead of writing the secret into `config.toml`.

## Local MCP (stdio)

The local server additionally exposes `publish_markdown_file`, which runs the CLI's asset scanning chain (local images uploaded and deduplicated automatically).

Install the CLI with Node.js 20.19.0 or newer and sign in to the default instance from a terminal.

```bash
npm install -g mote-cli
mote login
```

Configure the client to launch `mote mcp`. If it cannot find `mote`, use the absolute path to that executable. The process waits for MCP input and reserves stdout for protocol messages.

```json
{
  "mcpServers": {
    "mote": {
      "command": "mote",
      "args": ["mcp"]
    }
  }
}
```

Use the same OS user and `XDG_CONFIG_HOME` as the Mote CLI. The command accepts no publishing flags. To select a self-hosted OAuth instance explicitly, follow these steps.

1. Run `mote login --api https://mote.example.com --auth-mode oauth` interactively.
2. Set `MOTE_API_URL=https://mote.example.com` and `MOTE_AUTH_MODE=oauth` in the stdio process environment.

Do not put OAuth tokens in the MCP JSON. Local tools share the Mote credential store and refresh lock; they never initiate browser login.
Each tool call reads current credentials. After logout, even an already-running process refuses further OAuth publishing.

For unattended publishing, explicitly select `service` and inject the three service variables described in [machine publishing](authentication.md#machine-publishing). Static `MOTE_TOKEN`/config remains available only when token mode is selected. Environment selection belongs to the MCP parent process; changing an unrelated terminal's exports does not change it.

### Tool: `publish_markdown_file`

| Parameter     | Type    | Required | Description                                                    |
| ------------- | ------- | -------- | -------------------------------------------------------------- |
| `path`        | string  | ✅       | Path to a local Markdown file                                  |
| `noAssets`    | boolean | no       | Skip local image uploads on creation only (default `false`)    |
| `documentId`  | string  | update   | Verified target ID from [document history](#markdown-versions) |
| `revision`    | integer | update   | Reviewed revision of the target document                       |
| `operationId` | string  | update   | Fresh UUID v4. Local creation can assign one automatically     |
| `projectRoot` | string  | no       | Absolute local root for pending records                        |

Returns `{ id, url, markdownBytes, assetCount, totalBytes }` plus `operationId` for a tracked publication. Updates also return `previousVersion`, `version`, `revision` and `access`.

## Troubleshooting

- **`401 / UNAUTHORIZED`** — confirm the deployment and selected auth mode. Static mode: check the configured token source without printing it; Access: check the user grant or machine policy and renew credentials explicitly.
- **Tool not visible** — remote: verify the connector/`.mcp.json` entry and that the client supports remote (Streamable HTTP) servers. For local MCP, set `command` to the installed `mote` executable and `args` to `["mcp"]`. Restart the server and check `tools/list`.
- **`no publish token configured`** (local) — static mode requires `MOTE_TOKEN` or config `token`; an Access instance instead requires OAuth login or explicit service mode.

- **OAuth login required** — CLI/stdio: run `mote auth login --api <your-instance-origin> --auth-mode oauth` interactively for the same origin; Codex remote: use `codex mcp login mote`. Do not copy credentials between them.
- **Service configuration invalid** — set the service API origin, Client ID and Client Secret, and explicitly select service mode. Never fall back to OAuth.
- **Unknown publish outcome** — do not automatically repeat the call. A document, site or version may already exist. [Query the original operation](#publication-recovery) or follow [Unknown publication outcome](cli.md#unknown-publication-outcome) for older uploads.

## Markdown versions

Use `list_document_versions` to review a document without changing it. Only update or roll back on the owner's explicit request. Require `update-document` or `rollback-document` in the returned `actions` for the chosen write. Passing no target to a publication tool creates a separate document, even for a linked file.

| Tool                                                  | Arguments and result                                                                                                                                                                |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_document_versions`                              | `documentId` and optional `before`. Review `currentVersion`, `revision`, `access`, `state`, `actions`, `items` and `nextBefore`                                                     |
| `publish_markdown`                                    | To replace the entire document, supply inline `markdown`, optional `name`, plus `documentId`, the reviewed `revision` and a fresh `operationId`. Text uploads carry no local images |
| `publish_markdown_file` (local)                       | Supply the file `path` and the same three update fields. Include all local assets                                                                                                   |
| `rollback_document`                                   | `documentId`, target `version`, reviewed `revision` and a fresh `operationId`                                                                                                       |
| `list_document_links` and `get_document_link` (local) | Absolute `projectRoot`. Get also requires the project-relative `file`                                                                                                               |
| `link_document` and `unlink_document` (local)         | Same root and file. Supply a verified `documentId` to associate, or `ifDocumentId` to remove only the expected association                                                          |

A local association helps identify a candidate. Check the API origin and the user's intent before acting. Protected creation tools remain creation-only. Confirm the server advertises the target fields and `get_publication_operation`. Save the operation ID before submission. Verify `id`, `url`, `previousVersion`, `version`, `revision` and unchanged access on success. After an interruption check the original ID and distinguish the committed version from the current live version. Never fall back to creation or drop local images.
