# mote-cli

Publish Markdown, HTML or a static site with `mote`. Start a local MCP server with `mote mcp`.

## Install

```bash
npm install -g mote-cli
```

Requires Node.js 20.19.0 or newer.

Version 0.10.0 adds offline Site checks, project links, owner management, private drafts and publication recovery. Run `mote --version` after upgrading. Restart any local `mote mcp` process and refresh its tool list.

## Usage

Log in to an Access-enabled instance and publish:

```bash
mote login
mote README.md
```

The default instance is `https://mote.pub`, which permits only approved publishers. For your own instance, use `mote login --api https://mote.example.com --auth-mode oauth`. Login remembers the instance; explicit environment/config overrides still take precedence when publishing. `mote auth login` is an alias for `mote login`; use `mote auth status` to check credentials and `mote auth logout` to remove local OAuth credentials. The [authentication guide](https://github.com/flc1125/mote/blob/main/docs/authentication.md) covers configuration selection, secure storage and machine mode. Installing this package does not deploy Workers.

For your own static-token instance, explicitly select token mode:

```bash
export MOTE_TOKEN="your-token"
export MOTE_API_URL="https://mote.example.com" # your own token-mode instance
export MOTE_AUTH_MODE="token"

mote README.md
```

```text
Published:

https://mote.example.com/7Vk3mQ9x2NFaP4Ls
```

Local images referenced by Markdown or supported HTML are uploaded automatically (deduplicated, opaque URLs). In a terminal, publishing shows scanning progress and a content summary on stderr before uploading. Use `--verbose` to include progress in redirected logs, `--json` for machine-readable output without progress, `--no-assets` to skip local-image uploads while retaining their references, and `--help` for everything else.

Ordinary Markdown publishing creates a new URL. Each version keeps an immutable copy of the document and its uploaded images. On a version-enabled instance, use `mote report.md --link` once and `mote report.md --update` for later revisions. Run `mote doc --help` for history, rollback and linking existing documents. Never repeat an uncertain write. By default, anyone with the URL can read the document while it is active.

## Passwords and expiration

On supported instances, set a password, an expiration, or both when creating a document or Site.

```bash
# Enter the password twice at the hidden prompts.
mote report.md --password --expires-in 7d

# Keep the site locked until you set a password privately in Admin.
mote ./dist --lock-until-set --json
```

Use `--expires-in 7d` alone for a time-limited link. For a fixed deadline, use `--expires-at` with a time zone. Check the returned access mode and expiration before sharing. Manage existing links with [owner commands](#manage-existing-links) or Admin. See [passwords and expiration](https://github.com/flc1125/mote/blob/main/docs/cli.md#passwords-and-expiration) for automation options.

## Static sites

On a Site-enabled instance, publish a single HTML file as `index.html` or a complete build directory with a root `index.html`. Scripts can run in the browser. Review the files before publishing.

```bash
# On instances with custom subdomains, request a name at creation.
mote ./dist --subdomain weekly --json
# Save the returned siteId as SITE_ID to update that site.
mote ./dist --site "$SITE_ID" --json
```

Omit `--subdomain` for a random address. Share `customUrl` when present, otherwise share `url`. An update replaces the entire site at the same addresses and preserves the current password and expiration settings. To publish a directory named `mcp`, use `mote ./mcp`.

## Review an update privately

Run the offline check first. Once it passes, an owner signed in with OAuth on a [draft-enabled instance](https://github.com/flc1125/mote/blob/main/docs/cli.md#private-site-drafts) can save the build for review.

```sh
mote site check ./dist --json
mote ./dist --site "$SITE_ID" --draft --json
```

Open the owner-only preview in Admin. Readers keep seeing the current version until you promote the draft. To remember the target locally, run `mote site link "$SITE_ID" --directory dist --json`. Updates still require an explicit `--site`.

## Recover an interrupted publication

On [recovery-enabled instances](https://github.com/flc1125/mote/blob/main/docs/cli.md#recover-a-publication), the CLI and local MCP share a private list of pending operations. Match the original operation, then query its ID using the same account and instance.

```sh
mote operation pending --json
mote operation status "$OPERATION_ID" --json
```

Check the original receipt and the current version separately. If the outcome is unknown, keep the ID and avoid resubmitting. A generated password cannot be recovered.

## Manage existing links

With owner OAuth and server support, use a publication ID to change sharing settings without uploading content.

```sh
mote access show site "$SITE_ID" --json
mote site subdomain set "$SITE_ID" weekly
mote access password set document "$DOC_ID"
mote access expiry set site "$SITE_ID" --expires-in 7d
```

Writes ask for confirmation. Scripts must pass `--if-revision <n> --yes` using the last verified revision. See [manage existing links](https://github.com/flc1125/mote/blob/main/docs/cli.md#manage-existing-links) for reader sessions, password delivery and conflict handling.

## Local MCP

Run `mote login` in a terminal, then configure your MCP client to launch the installed command over stdio. The server shares the CLI login and can publish Markdown, HTML and local directories.

For a new protected share, use the matching [`_with_access` tool](https://github.com/flc1125/mote/blob/main/docs/mcp.md#protected-creation). Choose `passwordMode: "pending"` to keep the password out of chat. To update a Site, use its regular tool with `siteId`.

```json
{
  "mcpServers": {
    "mote": { "command": "mote", "args": ["mcp"] }
  }
}
```

Full documentation: [github.com/flc1125/mote](https://github.com/flc1125/mote) — [CLI reference](https://github.com/flc1125/mote/blob/main/docs/cli.md) · [Self-hosting](https://github.com/flc1125/mote/blob/main/docs/self-hosting.md) · [MCP](https://github.com/flc1125/mote/blob/main/docs/mcp.md)

## License

MIT
