# Mote Skill

The `mote` skill teaches AI agents **when and how** to publish Markdown, HTML and static sites with Mote — it contains no upload implementation of its own (it drives the CLI or the MCP tools).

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

## What it does

Ask the agent to publish a document, share a self-contained HTML page, or publish a static build directory. The skill checks the configured instance, available tools, file limits and link privacy.

- Markdown text uses `publish_markdown`. With local images, use the CLI or local `publish_markdown_file` and preserve relative paths. Edits require a new URL.
- HTML text uses `publish_html`. For a local file use `publish_html_file`. For a build with resources use `publish_site` on the directory containing `index.html`. Both path tools require local stdio or the corresponding CLI command. Scripts execute on the site. Inspect the full build for sensitive files.
- A request to update a specific site requires its verified `siteId`. Confirm an ambiguous target first. Each update replaces the complete snapshot at the fixed URL. Omit the ID only to create a new site.

The agent returns the URL verbatim and, for a site, its ID and version. Anyone with the link can read the content. Never publish credentials or copy private links into logs.

Reading, editing, or previewing a local document alone does not trigger publishing.
Links to other local documents do not publish those documents automatically.
For formulas, diagrams, and other extensions, see the [compatibility reference](markdown.md)
and [live specimen](https://mote.pub/PBqEnukxpQrkamSi). Unsupported syntax can remain
readable source even when publication succeeds.

## Requirements

The skill itself is just instructions — publishing still needs:

- The mote-cli package or a source build, with explicit authentication configuration or a valid Mote OAuth login (see [CLI reference](cli.md) and [authentication](authentication.md)). Self-hosted users should keep their intended instance configuration, or
- A Mote MCP server connected (see [MCP guide](mcp.md))

Check `tools/list` for Site support. Only the local server exposes file and directory tools. Authentication failures must be reported to the user. The skill does not:

- Create credentials or initiate browser login without authorization.
- Read another client's keychain or switch to an old token.

Explicit requests for login assistance can be handled within the user's authorized scope.
Do not automatically repeat a publication after a timeout or unknown outcome.
Preserve non-secret error details and ask the instance administrator to investigate, following [Unknown publication outcome](cli.md#unknown-publication-outcome).
If the outcome remains unknown, explain the duplicate-publication risk and publish again only with the user's explicit approval.
