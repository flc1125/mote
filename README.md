<p align="center">
  <br>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.png">
    <img src="docs/assets/logo.png" alt="Mote" width="280">
  </picture>
  <br><br>
</p>

<p align="center">
  <strong>Files in, URL out.</strong><br>
  Publish Markdown and static sites, then update them at the same URL.
</p>

<p align="center">
  <a href="https://github.com/flc1125/mote/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/flc1125/mote/ci.yml?branch=main&style=flat-square" alt="CI"></a>
  <a href="https://www.npmjs.com/package/mote-cli"><img src="https://img.shields.io/npm/v/mote-cli?style=flat-square" alt="npm"></a>
  <a href="https://www.npmjs.com/package/mote-cli"><img src="https://img.shields.io/npm/dm/mote-cli?style=flat-square" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A5%2020.19.0-brightgreen?style=flat-square" alt="Node ≥ 20.19.0"></a>
</p>

<p align="center">
  <a href="#-quick-start">Quick Start</a> •
  <a href="https://mote.pub/MxNfTmvTNxMnrbkU">Live Demo</a> •
  <a href="docs/README.md">Documentation</a> •
  <a href="docs/self-hosting.md">Self-hosting</a> •
  <a href="README.zh-CN.md">简体中文</a>
</p>

---

## ✨ Features

- 🔒 **Markdown snapshots** — create a new URL by default or [update the same document](docs/cli.md#markdown-versions) on a version-enabled instance
- 🌐 **Static sites** — on enabled instances, publish HTML, CSS, JavaScript and assets to a random subdomain and update it in place
- 🔑 **Sharing controls** — anyone with a link can read by default. On enabled instances, set a [password or expiration](docs/cli.md#passwords-and-expiration) for individual Markdown documents and Sites
- 🔗 **[Manage existing links](docs/cli.md#manage-existing-links)** — on enabled instances, the owner can rename Sites, rotate passwords, revoke reader sessions and renew links from the CLI or MCP
- 🖼️ **Local images** — referenced images are uploaded automatically, deduplicated, and served from opaque URLs
- ⚡ **Server rendering** — Markdown runs on Workers and R2 alone. Managed publishing adds a D1 catalog.
- 🤖 **Agent-ready** — CLI `--json` output, plus remote and local MCP servers

Pages remain available only while the instance and its storage operate. Viewer updates can change presentation; remote images depend on their hosts. Search-engine directives are not access control and do not guarantee exclusion from search results.

## 🚀 Quick Start

Use Mote from the terminal, from an AI agent, or both — pick what fits your workflow.

### CLI

With Node.js 20.19.0 or newer and publishing permission on `https://mote.pub`, create a file named `hello.md` containing `# Hello, Mote`, then run from its folder:

```bash
npm install -g mote-cli
mote login
mote hello.md
```

```text
Published:

https://mote.pub/7Vk3mQ9x2NFaP4Ls
```

<sub>Live sample → [a project update with images, tables, and code](https://mote.pub/MxNfTmvTNxMnrbkU) · [Markdown source](docs/examples/weekly-report.md)</sub>

Open the returned URL to read your page. Repeating `mote hello.md` creates a new URL.

To keep the address you just shared, use [Markdown versions](docs/cli.md#markdown-versions) with `mote-cli` 0.11.0 or later and owner OAuth on an enabled instance. Set `DOC_ID` to the ID from your own receipt or Admin.

```sh
mote doc link hello.md "$DOC_ID"  # Remember the existing document locally
mote doc versions hello.md        # Review the current version
mote hello.md --update            # After editing, replace the document and its images
```

For a new file, `mote report.md --link` publishes and links it in one step. Keep `.mote/documents.json` out of Git.

Need an instance or help signing in? Follow [Publish your first document](docs/quick-start.md). For your own Access-enabled instance, log in with `mote login --api https://mote.example.com --auth-mode oauth`. Instance selection and other authentication modes are covered in [authentication](docs/authentication.md).

Full options, configuration, scripting and source installation: [CLI reference](docs/cli.md).

### MCP

Point your agent at the remote MCP endpoint — on Access-enabled instances it authenticates over OAuth:

```json
{
  "mcpServers": {
    "mote": {
      "type": "http",
      "url": "https://mote.pub/api/mcp"
    }
  }
}
```

For local files and directories, configure the MCP client with `"command": "mote"` and `"args": ["mcp"]`. The [MCP guide](docs/mcp.md) covers local tools and the remote text tools.

### Skill

Teach your agent when and how to publish with Mote:

```bash
npx skills add flc1125/mote
```

The [Skill](docs/skill.md) guides your agent through the CLI or MCP tools you already have. Installing it leaves your CLI and MCP versions unchanged.

## 🌐 Static sites

On instances that enable [custom subdomains](docs/cli.md#custom-subdomains), request a name when creating a Site with `mote ./dist --subdomain weekly --json`. The owner can also name an existing Site in Admin. Both addresses follow the same version.

Use the installed [CLI](docs/cli.md) with a Site-enabled instance. Publish the build directory, then use the returned site ID for updates.

```bash
mote ./dist --json
# Set SITE_ID to the returned siteId when replacing this site.
mote ./dist --site "$SITE_ID" --json
```

A single HTML file becomes `index.html`. To include local resources, publish the entire build directory with a root `index.html`. Scripts run as supplied. Review the files before sharing. Each update replaces the whole snapshot at the same URL, counting every path including the entry. The owner can manage links and roll back versions in Admin. Uploads stay in the CLI or MCP.

### Checking a site, reviewing changes and recovering a result

Use [`mote-cli` 0.10.0 or later](CHANGELOG.md) for these CLI and local MCP features. After upgrading, restart `mote mcp` and refresh the tool list. For remote MCP, check `tools/list` on your instance. Drafts and recovery also require server support.

- **Before uploading**, run `mote site check ./dist` to check local assets offline. [Link the project](docs/cli.md#local-site-checks-and-project-links) to remember an existing Site. Updating it still requires an explicit target.
- **Before replacing a live site**, use a [private draft](docs/cli.md#private-site-drafts) to review the new snapshot as the owner. Readers keep seeing the current version until you promote the draft.
- **After a lost response**, [check the original operation](docs/cli.md#recover-a-publication) for a tracked Markdown or Site upload. An empty pending list cannot confirm failure. Avoid resubmitting while the outcome is unknown.

## 📝 Markdown support

- Tables, task lists, alerts, foldable admonitions and content tabs.
- Code titles and line highlighting; image widths and captions.
- Text highlights, definition lists, abbreviations, footnotes and Chinese emphasis compatibility.
- Math formulas and a supported subset of Mermaid diagrams, with processing limits.

Server-rendered content stays readable without JavaScript. Fixed scripts enhance navigation, code copying, image viewing and footnote previews. CSP restricts these scripts. Document content cannot run scripts.

[Compatibility reference and limits](docs/markdown.md) · [Live compatibility specimen](https://mote.pub/PBqEnukxpQrkamSi) · [Markdown source](docs/examples/markdown-compatibility.md)

## 🏠 Self-hosting

Run your own instance on Cloudflare: [docs/self-hosting.md](docs/self-hosting.md), including free-tier limits and capacity considerations.

## 📏 Limits

| Item            | Limit                          |
| --------------- | ------------------------------ |
| Markdown        | ≤ 2 MiB                        |
| Single image    | ≤ 10 MiB                       |
| Whole bundle    | ≤ 20 MiB                       |
| Uploaded assets | ≤ 50                           |
| Image formats   | png / jpeg / webp / gif / avif |
| Site file       | ≤ 10 MiB                       |
| Site snapshot   | ≤ 20 MiB                       |
| Files per site  | ≤ 200                          |

1 MiB = 1,048,576 bytes. For Markdown, the CLI counts assets after content deduplication; remote images are not included. The bundle limit is Markdown plus uploaded image bytes. See [exact limits](docs/protocol.md#大小与数量限额).

Markdown rejects uploaded SVG images and inline SVG in raw HTML. Static Mermaid diagrams
use separately sanitized, generated SVG.

## 📚 Documentation

- [Documentation index](docs/README.md) — guides and references organized by task.
- [First publication](docs/quick-start.md) — install, sign in and publish your own file.
- [CLI](docs/cli.md) · [Authentication](docs/authentication.md) · [MCP](docs/mcp.md) · [Skill](docs/skill.md) · [Markdown compatibility](docs/markdown.md)
- [Self-hosting](docs/self-hosting.md) · [Deployment operations](docs/deployment.md)
- [Migration notes](docs/migrations.md) · [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md) · [Security policy](SECURITY.md)

> Cloudflare Workers Builds deploys production from `main` and the test environment from `develop`. Each environment has [independent builds](docs/deployment.md#expected-workers-builds-settings) for API, Viewer, Admin and Site. Never merge `develop` into `main`. Stable tags publish the CLI and GitHub Release.

## 📄 License

Mote is released under the [MIT License](LICENSE).
