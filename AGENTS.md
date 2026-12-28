# Repository Guidelines

## Project Structure & Module Organization

Mote is a TypeScript/pnpm monorepo for publishing immutable Markdown snapshots and versioned static sites on Cloudflare Workers. R2 stores content and D1 tracks managed publications.

- `apps/cli`: CLI, asset scanning, authentication, and uploads.
- `apps/mcp`: local stdio MCP server built on the CLI pipeline.
- `apps/api`: authenticated REST and remote MCP Worker.
- `apps/viewer`: Markdown rendering, image delivery and reader access checks.
- `apps/site`: static files, Site aliases, version previews and owner-only draft previews.
- `apps/admin`: owner-only link management, reader settings and Site version review.
- `apps/auth-probe`: isolated Access verification app.
- `packages/core`, `protocol`, `renderer`: primitives, wire contracts, and safe rendering.
- `packages/access`: shared Cloudflare Access identity verification.
- `packages/storage`: D1 migrations, publication state, reader policies and recovery.
- `packages/theme`: shared design tokens and baseline CSS for Mote's own pages.
- `docs/`: architecture, protocol, security, and deployment guidance.

Keep shared behavior in packages. Tests live beside source as `src/*.test.ts` or in an app-level `test/` directory.

## Build, Test, and Development Commands

Use Node.js 26 for development and repository checks, matching CI. The published CLI supports Node.js 20.19.0 or newer. Use the pinned pnpm version from `package.json`.

- `pnpm install --frozen-lockfile`: install locked dependencies.
- `pnpm docs:check`: validate documentation links, release references, and upload limits.
- `pnpm lint`: run ESLint across the repository.
- `pnpm typecheck`: type-check every workspace package.
- `pnpm test`: run all Vitest suites, including Worker integration tests.
- `pnpm build`: build CLI/MCP bundles and dry-run Workers.
- `pnpm format:check`: verify Prettier formatting.
- `pnpm --filter @mote/cli test`: test one package.
- `pnpm --filter @mote/api dev`: run a Worker locally with Wrangler.

Before opening a PR, run the same sequence enforced by `.github/workflows/ci.yml`, including `pnpm --filter @mote/cli test:package`.

## Coding Style & Naming Conventions

TypeScript is strict and ESM-only. Use two-space indentation, single quotes, semicolons, and Prettier defaults. Use `camelCase` for functions/variables, `PascalCase` for types/classes, and uppercase snake case for constants. Preserve `.js` suffixes in relative imports. Prefer dependency injection at network/storage boundaries.

## Testing Guidelines

Use Vitest and name files `*.test.ts`. Add regression tests with every behavior change, especially for authentication, URL/path validation, multipart limits, manifest-last commits, cache headers, and XSS defenses. Do not weaken assertions to accommodate environment failures; Worker tests may require loopback networking and writable Wrangler logs.

## Commit & Pull Request Guidelines

Follow Conventional Commits: `feat:`, `fix:`, `docs:`, and `chore:`; add `!` for breaking changes. Keep commits focused. PRs should explain behavior, affected packages, security or migration implications, and validation. Link relevant issues. Include screenshots only for renderer/theme changes; never include secret URLs or credentials.

## Branches and automatic deployment

- Start implementation and maintenance branches from current `main`. Keep each change on its own branch. For integration testing, send that branch to `develop`. Submit production PRs from the original change branch to `main`.
- **Never merge `develop` into `main`**, including via a PR, squash, rebase or an intermediate branch. If a fix exists only on `develop`, port the specific reviewed commits onto a fresh branch from `main`. Synchronize shared changes from `main` to `develop`.
- Pushes to `main` automatically deploy production. Pushes to `develop` automatically deploy `access-test`. Cloudflare Workers Builds runs separate API, Viewer, Admin and Site builds for each environment. Routine branch deployments and read-only rollout checks are preauthorized. Do not ask for deployment confirmation again or run a duplicate manual deploy.
- Keep the maintainer's PR merge decision separate from deployment. Check CI before merging. After a deployment, match the intended branch and SHA to all four builds, active Worker versions and traffic. Verify health, Admin login protection and Site routing using the [deployment guide](docs/deployment.md). Check migrations and rollout order before pushing changes that depend on them.

## Security & Configuration

Never commit tokens, OAuth credentials, `.dev.vars`, private keys, or local Wrangler/config files. Use explicit fake values in tests. Preserve authentication-before-body-read, capability-URL privacy, raw-HTML blocking, MIME magic-byte checks, and immutable publication semantics. Access-policy changes and exceptional manual production operations require separate review. Branch deployments do not run database migrations or publish npm releases.
