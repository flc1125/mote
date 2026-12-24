# Mote Skill

The `mote` skill helps an agent publish Markdown, HTML or a static site and update a site at its existing URL. It uses the CLI or MCP tools configured for your instance.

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

The skill lives at [`skills/mote/SKILL.md`](../skills/mote/SKILL.md) in this repository.

It includes Codex display metadata in `agents/openai.yaml` and bundled Mote icons
in `assets/`, so the branding remains available when only the skill directory is
installed. Other clients can use `SKILL.md` without this optional UI metadata.
Brand artwork is maintained in `docs/assets`; run `node scripts/brand/sync.mjs`
after changing it. The existing brand check also verifies the skill's icon copies.

## Requirements

Installing the skill gives the agent instructions. Choose an available publishing tool for the content you want to share.

- The **CLI** supports HTML and static directories starting with `mote-cli` 0.9.0. Check `mote --version` and `mote --help` for Site support. Older versions can still publish Markdown.
- **Managing existing links** requires owner OAuth, an enabled instance and a client that lists `get_publication_settings` or supports `mote access show`. Version 0.9.1 only includes creation options.
- **Custom subdomains, passwords and expiration at creation** require `mote-cli` 0.9.1 or later for CLI and local MCP, plus support on the target instance. After upgrading, restart the local MCP server and refresh the tool list. Reinstall the Skill in the same scope to update its instructions.
- For **local MCP**, set the client command to `mote` and the arguments to `["mcp"]`. This starts a stdio server that shares the CLI login and can read local paths. To publish a directory named `mcp` directly, run `mote ./mcp --json`.
- For **remote MCP**, keep the configured endpoint and use the client's own authorization. Check `tools/list` for `publish_html`. The remote endpoint accepts text only. Local images, files and directories require a local tool.

See the [CLI reference](cli.md), [authentication guide](authentication.md) and [MCP setup examples](mcp.md#local-mcp-stdio). Self-hosted users should keep their intended instance configuration.

## Sharing examples

| Ask the agent                                                              | Expected behavior                                                                                                                                                      |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| “Share `report.md` for 48 hours.”                                          | Use `--expires-in 48h` or the local `publish_markdown_file_with_access` tool with `passwordMode: "none"` and `expiresIn: "48h"`. Confirm link access and the deadline. |
| “Publish `dist` as `weekly` for seven days. I'll set a password in Admin.” | Request the subdomain and a pending password in one upload. The link stays locked until the owner sets the password. The seven days start at publication.              |
| “Update that Site with the new build.”                                     | Use the verified `siteId` and the regular publishing tool. Keep the name, password and deadline.                                                                       |
| “Extend the deadline on this document.”                                    | Read the settings, confirm the deadline and update it using the returned revision. Use Admin if management is unavailable.                                             |

For protected shares the agent checks the matching [creation tool and access receipt](mcp.md#protected-creation). It stops if protection is unavailable or unconfirmed. Set your own password privately in Admin. A generated password can appear in tool history, so the agent needs explicit permission to request one through MCP.

## What it does

For an existing Site, use [management tools](mcp.md#manage-existing-links) to bind, rename or detach a subdomain. Pass `subdomain` to a publishing tool only when creating a Site. The Skill checks CLI help or the MCP tool schema, prefers `customUrl` for sharing and keeps `siteId` for updates. If you only know the alias, look up the Site ID in Admin. See [custom subdomains](cli.md#custom-subdomains).

Ask the agent to publish a document, share a self-contained HTML page, or publish a static build directory. The skill checks the configured instance, available tools, file limits and link privacy.

- Markdown text uses `publish_markdown`. With local images, use the CLI or local `publish_markdown_file` and preserve relative paths. Edits require a new URL.
- HTML text uses `publish_html`. For a local file use `publish_html_file`. For a build with resources use `publish_site` on the directory containing `index.html`. Both path tools require local stdio or the corresponding CLI command. Scripts execute on the site. Inspect the full build for sensitive files.
- A request to update a specific site requires its verified `siteId`. For example, ask “Publish the new `dist` directory at the same URL as the site we just created.” The CLI uses `mote ./dist --site "$SITE_ID" --json`. MCP tools take `siteId` inside `params.arguments` alongside `path` or `html`. Each update replaces the complete snapshot. Confirm an ambiguous target first and omit the ID only to create a new site.

The agent returns the URL verbatim and, for a site, its ID and version. Link access is the default. For protected content, check the [access receipt](mcp.md#protected-creation) before sharing. Never publish credentials or copy private links into logs.

Reading, editing, or previewing a local document alone does not trigger publishing.
Links to other local documents do not publish those documents automatically.
For formulas, diagrams, and other extensions, see the [compatibility reference](markdown.md)
and [live specimen](https://mote.pub/PBqEnukxpQrkamSi). Unsupported syntax can remain
readable source even when publication succeeds.

## Authentication and retries

Report authentication failures to the user. Start a browser login only with authorization. Never read another client's keychain or switch to an old token.
Do not automatically repeat a publication after a timeout or unknown outcome.
Preserve non-secret error details and ask the instance administrator to investigate, following [Unknown publication outcome](cli.md#unknown-publication-outcome).
If the outcome remains unknown, explain the duplicate-publication risk and publish again only with the user's explicit approval.
