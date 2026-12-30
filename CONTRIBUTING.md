# Contributing to Mote

This guide covers working on Mote from a source checkout. For publishing documents, start with the [quick-start tutorial](docs/quick-start.md). For operating an instance, see [self-hosting](docs/self-hosting.md) and [deployment operations](docs/deployment.md).

## Development tools

- Use **Node.js 26**, matching [CI](.github/workflows/ci.yml).
- Use the exact **pnpm** version in the root [`packageManager`](package.json) field. With Corepack installed, run `corepack enable` and let the project select its pinned version. Otherwise, install that exact pnpm version before proceeding.
- Use Git to create a branch and submit a pull request.

The published CLI supports Node.js 20.19.0 or newer.

## Set up a checkout

Fork the repository if you need your own push destination, then clone it (substitute your fork URL as needed):

```bash
git clone https://github.com/flc1125/mote.git
cd mote
pnpm --version
pnpm install --frozen-lockfile
git switch -c docs/your-change
```

Run workspace commands below from the repository root. Use a branch name that describes your change.

## Repository map

| Path                                  | Responsibility                                                 |
| ------------------------------------- | -------------------------------------------------------------- |
| `apps/cli`                            | CLI commands, local asset scanning, credentials and uploads    |
| `apps/mcp`                            | Local stdio MCP server using the CLI publishing pipeline       |
| `apps/api`                            | Authenticated REST and remote MCP Worker                       |
| `apps/viewer`                         | Markdown rendering, images and reader access checks            |
| `apps/site`                           | Static files, aliases, version and private draft previews      |
| `apps/admin`                          | Owner-only link settings, version review and rollback          |
| `packages/access`                     | Cloudflare Access identity verification                        |
| `packages/storage`                    | D1 migrations, publication state, reader policies and recovery |
| `apps/auth-probe`                     | Isolated Access verification app                               |
| `packages/core`, `packages/protocol`  | Shared primitives and wire contracts                           |
| `packages/renderer`, `packages/theme` | Safe rendering, design tokens and baseline styles              |
| `skills/mote`                         | Agent instructions and task-specific CLI and MCP guides        |
| `scripts`                             | Worker builds, catalog backfill, package and release checks    |
| `docs`                                | User guides, references, design and operations documentation   |

Keep shared behavior in packages. Tests live next to source as `*.test.ts` or in an app's `test/` directory. Start with the [documentation index](docs/README.md) for architecture, protocol and security details.

## Develop locally

Build and inspect the CLI without installing it globally:

```bash
pnpm --filter @mote/cli build
node apps/cli/dist/cli.js --help
```

Run a focused suite while working:

```bash
pnpm --filter @mote/cli test
```

For local Worker development:

```bash
pnpm --filter @mote/api dev
```

Wrangler prints the local address; `/api/health` is the API health endpoint. Run `pnpm --filter @mote/viewer dev` for the Viewer (`/health`). Local health checks do not establish a complete authenticated publishing setup: the checked-in configuration uses Access. The Worker integration suites provide isolated storage and authentication fixtures for testing request behavior. Instance configuration and end-to-end deployment are covered by [self-hosting](docs/self-hosting.md).

### Publisher API routes

Put new v1 publisher endpoints under `/api/v1/`. The [publisher Access application](docs/self-hosting.md#access-enabled-deployments) covers this prefix with `/api/v1/*`. Keep the Worker's authentication checks before reading the body and verify ownership for management actions. Test both allowed and denied requests. Review Access coverage separately for a new prefix or the bare `/api/v1` path. Keep `/api/health` public and preserve the exact `/api/mcp` OAuth resource.

## Verify a change

Before submitting a PR, run the same sequence as CI:

```bash
pnpm install --frozen-lockfile
pnpm docs:check
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm --filter @mote/cli test:package
pnpm format:check
```

`pnpm build` bundles the CLI/MCP and performs credential-free Worker dry-runs. `test:package` checks the packed CLI as the release workflow does. These checks do not deploy Workers or publish npm packages.

Worker integration tests need loopback networking and writable Wrangler logs. One real system credential-store test is opt-in and skipped by default; see [`native-auth.test.ts`](apps/cli/test/native-auth.test.ts) for its `MOTE_NATIVE_AUTH_TEST=1` switch. Do not weaken assertions to accommodate a restricted test environment.

Use `pnpm format` to apply repository formatting, then review the diff. For documentation changes, also verify that examples match the implementation.

### Documentation checks

Run `pnpm docs:check` with the contributor Node.js 26 environment. It imports the core upload constants directly from TypeScript, so no build is required.

- The inventory comes from `git ls-files`; content is read from the working tree. Stage new documents and assets with `git add` before checking them. A link to an untracked file fails even if that file exists locally. Scratch directories (`.docs`), dependencies and build output are excluded.
- Markdown links and images, reference-style links, HTML `href`/`src`/`srcset`, GitHub-style heading anchors and explicit HTML IDs are checked. Root-relative paths start at the repository root. Fenced, indented and inline code, HTML code examples and comments are excluded from link scanning. JSON fences must parse.
- Links to this repository's `main` are checked locally. Versioned repository links must name a release recorded in the changelog; historical paths and anchors are not checked against today's files. The CLI package version must have exactly one non-empty release section, using the same validation as the release workflow. Third-party versions and historical installation commands are not treated as current-version requirements.
- The canonical upload tables in both root READMEs and `docs/protocol.md`, including the exact byte counts and MiB definition, are compared with `packages/core/src/limits.ts`. If table labels change, update the selectors in `scripts/docs/contracts.mjs`. Other prose and rendering budgets still need review against the implementation.

The checker never fetches URLs or Git tags. External availability and historical page contents require a separate check when relevant; a passing result does not verify them. Errors include a file and source line and produce a nonzero exit code.

Checker regression tests run with `pnpm test`; for focused work use `pnpm exec vitest run --config scripts/vitest.config.mjs scripts/docs`.

## Code and documentation conventions

- TypeScript is strict, ESM-only, with two-space indentation, single quotes and semicolons. Preserve `.js` suffixes in relative imports.
- Use `camelCase` for functions and variables, `PascalCase` for types and classes, and uppercase snake case for constants.
- Prefer dependency injection at network and storage boundaries.
- Add meaningful regression coverage for behavior changes, especially authentication, path/URL validation, limits, manifest-last commits, caching and XSS defenses.
- Write user guides as direct descriptions of product behavior and usable steps. Keep release-specific differences in the [changelog](CHANGELOG.md) and [migration notes](docs/migrations.md).
- Use short sentences and one main action per procedure step. Define technical terms and use them consistently. Give the next action after an error or warning. Do not promise permanent availability or absolute privacy.
- Update corresponding translations when changing shared instructions. Preserve old heading anchors when moving linked sections.

Preserve authentication-before-body-read, capability-URL privacy, raw-HTML blocking, MIME magic-byte checks and immutable publication semantics. Use explicit fake credentials in tests. Keep tokens, OAuth credentials, `.dev.vars`, private keys and local Wrangler/config files out of commits.

## Submit a pull request

1. Keep the change focused and review `git diff` for unrelated edits or generated files.
2. Complete the checks above and record their results.
3. Use a Conventional Commit message such as `fix: validate image paths` or `docs: clarify login setup`; mark breaking changes with `!`.
4. Push your branch and open a PR describing the behavior, affected packages, validation, and any security or migration implications. Link relevant issues. Include screenshots for renderer/theme changes without exposing private document URLs or credentials.

Start each change on a branch from `main`. Send that branch to `develop` for integration testing and open the production PR from the original branch. Never merge `develop` into `main`. If needed, port individual fixes to a fresh branch from `main`.

Cloudflare Workers Builds automatically deploys the API, Viewer, Admin and Site on every push to `main` (production) or `develop` (test). No additional approval is needed for these routine deployments. Verify all four [rollout results](docs/deployment.md#validate-a-rollout). Access-policy changes and exceptional manual production operations require separate review. Report suspected vulnerabilities through the [security policy](SECURITY.md).
