# Mote Skill

The `mote` skill helps an agent publish Markdown and static sites, update them at the same URL and manage sharing settings. It uses the CLI or MCP tools configured for your instance.

Skills are installable via the [skills](https://github.com/vercel-labs/skills) ecosystem CLI.

## Install

```bash
npx skills add flc1125/mote
```

Useful variants:

```bash
# Preview what the repo offers
npx skills add flc1125/mote --list

# Install to specific agents
npx skills add flc1125/mote -a claude-code -a codex

# Non-interactive (CI)
npx skills add flc1125/mote --skill mote -g -a claude-code -y
```

For a manual install, copy the **entire** [`skills/mote/`](../skills/mote/) directory.
The [entry point](../skills/mote/SKILL.md) selects the relevant guides in
`references/` for each task. Copying only `SKILL.md` leaves out the commands,
examples and recovery instructions. Reinstall in the same scope to update all files.

It includes Codex display metadata in `agents/openai.yaml` and bundled Mote icons
in `assets/`, so the branding remains available when only the skill directory is
installed. Other clients can use `SKILL.md` without this optional UI metadata.
Brand artwork is maintained in `docs/assets`; run `node scripts/brand/sync.mjs`
after changing it. The existing brand check also verifies the skill's icon copies.

## Requirements

Installing the skill gives the agent instructions. Choose an available publishing tool for the content you want to share.

Use `mote-cli` 0.11.0 or later for Markdown file associations, history, updates and rollback. Version 0.10.0 introduced offline Site checks, Site project links, owner management, private drafts and recovery. Updating the Skill leaves the CLI and MCP servers unchanged.

Check `mote --version`, `mote site --help` and `mote operation --help`. For MCP, inspect the tool and its input fields with `tools/list`. Drafts and tracking also require support on the instance. See [publication recovery](mcp.md#publication-recovery) for project filters and missing records.

- The **CLI** supports HTML and static directories starting with `mote-cli` 0.9.0. Check `mote --version` and `mote --help` for Site support. Older versions can still publish Markdown.
- **One-click links** require owner OAuth on an enabled HTTPS instance. Check for `--share-link` in CLI help or `access.shareLink` and `shareUrl` in the protected MCP tool schemas. New publications with one-click links require [tracking](mcp.md#publication-recovery).
- **Managing existing links** requires owner OAuth, an enabled instance and a client that lists `get_publication_settings` or supports `mote access show`.
- **Custom subdomains, passwords and expiration at creation** require `mote-cli` 0.9.1 or later for CLI and local MCP, plus support on the target instance. After upgrading, restart the local MCP server and refresh the tool list.
- For **local MCP**, set the client command to `mote` and the arguments to `["mcp"]`. This starts a stdio server that shares the CLI login and can read local paths. To publish a directory named `mcp` directly, run `mote ./mcp --json`.
- For **remote MCP**, keep the configured endpoint and use the client's own authorization. Check `tools/list` for `publish_html`. The remote endpoint accepts text only. Local images, files and directories require a local tool.

See the [CLI reference](cli.md), [authentication guide](authentication.md) and [MCP setup examples](mcp.md#local-mcp-stdio). Self-hosted users should keep their intended instance configuration.

## Check a build before sharing

Ask “Check `dist` locally and show me the preview before publishing.” The agent inspects the output, previews it locally when possible and waits for your decision. An edit, a build or a preview request alone never authorizes an upload.

The agent checks `mote site --help` or the local MCP tool list. When available, it runs `mote site check` or `check_site_files` against the exact upload, even for a single HTML file. A failed or interrupted check stops the upload. With older clients the agent can inspect a build manually and tell you what it verified.

For example, if `index.html` references `site.css`, `app.js` and `/help/`, a folder with just the HTML and CSS can still be packaged. The [Site guide](../skills/mote/references/sites.md) tells the agent to flag the missing script and `help/index.html` before uploading. This review covers the files the agent inspected. Runtime requests and interactions need separate checks.

## Update a Markdown document

Ask “Publish `report.md` and remember it for future updates.” For an existing document, ask “Link `report.md` to the document in this receipt without uploading anything.” The agent keeps the mapping in `.mote/documents.json`. Keep this file private.

Later, ask “Show me the versions of `report.md`.” This only reads history. To replace the document, ask “Update the same link with the edited report and its images.” The agent verifies the instance, document ID, revision and permitted actions before uploading. If the association is missing or unverified, it needs an independently verified ID.

To restore an earlier snapshot, ask “Roll back the published report to version 2.” The agent checks the selected version and preserves the link's current access settings. Local files stay unchanged. Previewing or deleting individual versions requires Admin. See the [CLI commands](cli.md#markdown-versions) and [MCP tools](mcp.md#markdown-versions).

## Reuse a Site across conversations

Ask “Publish this project's `dist` as a new Site and remember it for future updates.” With [local project tools](mcp.md#local-site-tools), the agent checks for conflicts, verifies the new Site's receipt and saves its ID, API origin and relative directory. If saving fails, keep the receipt. Only the local association needs repair.

In a new conversation, ask “Update this project's existing Site.” The agent reads the local association, confirms the ID and instance against current owner settings, checks the build and publishes one replacement version with the verified ID. If the project moved, the local confirmation is missing or settings cannot be read, supply a trusted receipt or verify the target independently. Older clients and remote-only sessions also need an independently confirmed ID.

A one-off copy leaves the association intact. Running `mote ./dist` without `--site` always creates a new Site. Removing a local association leaves the live Site untouched.

## Review a private draft

“Show me the changes” stays local. “Save this build as an online draft for the existing Site” authorizes a single private upload. The agent verifies the target, checks the build and returns the owner's Admin preview entry with both version numbers. It leaves the project link and live Site unchanged.

“Make the draft I reviewed, version 5, live” authorizes promotion of that exact snapshot. The agent checks the current draft list, access settings and revision. Changed local files are irrelevant to this step. When several drafts might match, the agent asks which one to use. If the live version changed, the draft cannot be promoted. Without [draft tools](mcp.md#private-site-drafts) or the corresponding [CLI commands](cli.md#private-site-drafts), the agent stops before uploading.

## Sharing examples

| Ask the agent                                                              | Expected behavior                                                                                                                                                      |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| “Share `report.md` for 48 hours.”                                          | Use `--expires-in 48h` or the local `publish_markdown_file_with_access` tool with `passwordMode: "none"` and `expiresIn: "48h"`. Confirm link access and the deadline. |
| “Publish `dist` as `weekly` for seven days. I'll set a password in Admin.” | Request the subdomain and a pending password in one upload. The link stays locked until the owner sets the password. The seven days start at publication.              |
| “Update that Site with the new build.”                                     | Use the verified `siteId` and the regular publishing tool. Keep the name, password and deadline.                                                                       |
| “Extend the deadline on this document.”                                    | Read the settings, confirm the deadline and update it using the returned revision. Use Admin if management is unavailable.                                             |

For protected shares the agent checks the matching [creation tool and access receipt](mcp.md#protected-creation). It stops if protection is unavailable or unconfirmed. Set your own password privately in Admin. A generated password can appear in tool history, so the agent needs explicit permission to request one through MCP.

## Give readers a one-click link

Ask “Publish this report for a week with a random password and a one-click link that lasts one day. Both may appear here and in tool history.” Anyone with the complete link can use it and forward it. The agent requests both secrets in the same protected call and checks both deadlines. It puts the one-click link on its own line, followed by the normal address and password. A password request alone never adds a one-click link.

For a known password-protected publication, ask the agent to check the [one-click link status](mcp.md#one-click-share-links) or revoke a leaked link. Revocation preserves password access. A lost link cannot be retrieved. Replacing it requires your approval and invalidates the old link and its sessions.

## What it does

For an existing Site, use [management tools](mcp.md#manage-existing-links) to bind, rename or detach a subdomain. Pass `subdomain` to a publishing tool only when creating a Site. The Skill checks CLI help or the MCP tool schema, prefers `customUrl` for sharing and keeps `siteId` for updates. If you only know the alias, look up the Site ID in Admin. See [custom subdomains](cli.md#custom-subdomains).

Ask the agent to publish a document, share a self-contained HTML page, or publish a static build directory. The skill checks the configured instance, available tools, file limits and link privacy.

- Markdown text uses `publish_markdown`. With local images, use the CLI or local `publish_markdown_file` and preserve relative paths. For explicit same-address changes, verify the association and revision first. See [Markdown versions](mcp.md#markdown-versions). Never create a substitute link when an update is unavailable.
- HTML text uses `publish_html`. For a local file use `publish_html_file`. For a build with resources use `publish_site` on the directory containing `index.html`. Both path tools require local stdio or the corresponding CLI command. Scripts execute on the site. Inspect the full build for sensitive files.
- A request to update a specific site requires its verified `siteId`. For example, ask “Publish the new `dist` directory at the same URL as the site we just created.” The CLI uses `mote ./dist --site "$SITE_ID" --json`. MCP tools take `siteId` inside `params.arguments` alongside `path` or `html`. Each update replaces the complete snapshot. Confirm an ambiguous target first and omit the ID only to create a new site.

By default, the agent returns the normal URL from the receipt and, for a Site, its ID and version. Link access is the default. For protected content, check the [access receipt](mcp.md#protected-creation) before sharing. Never publish credentials or copy private links into logs.

The [verification guide](../skills/mote/references/verification.md) separates a successful publication from a reader's view. A password prompt can return HTTP 200. If a browser check fails after a valid receipt, the agent reports both outcomes and keeps the original link without uploading again.

Links to other local documents do not publish those documents automatically.
For formulas, diagrams, and other extensions, see the [compatibility reference](markdown.md)
and [live specimen](https://mote.pub/PBqEnukxpQrkamSi). Unsupported syntax can remain
readable source even when publication succeeds.

## Authentication and retries

Report authentication failures to the user. Start a browser login only with authorization. Never read another client's keychain or switch to an old token.
Do not automatically repeat a publication after a timeout or unknown outcome.
For a tracked write, [query the saved operation ID](cli.md#recover-a-publication) with the original identity. Report the committed version separately from the current version. See the [operation recovery guide](../skills/mote/references/recovery.md). For older uploads follow [Unknown publication outcome](cli.md#unknown-publication-outcome).
If the outcome remains unknown, explain the duplicate-publication risk and publish again only with the user's explicit approval.

For a multi-step change, check each result separately. If a rename succeeds and extending the deadline returns a revision conflict, the agent reads the latest settings and reports the new name and the outstanding change. See the [recovery guide](../skills/mote/references/troubleshooting.md).
