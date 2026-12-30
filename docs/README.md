# Mote documentation

[简体中文](zh-CN/README.md)

Publish Markdown or static sites from your terminal or an AI agent, operate your own instance, or contribute to Mote. Start with the task you want to complete.

## First publication

- [Publish your first document](quick-start.md) — choose an instance, sign in and publish a small Markdown file.
- [Project overview](../README.md) — features, examples and limits.
- [Self-hosting](self-hosting.md) · [简体中文](zh-CN/self-hosting.md) — create an instance if you do not have access to one.

## Everyday use

- [CLI reference](cli.md) — commands, configuration, local images and scripting.
- [Static sites](cli.md#static-sites) — publish HTML, update a site, [check local files](cli.md#local-site-checks-and-project-links) or review a [private draft](cli.md#private-site-drafts).
- [Sharing controls](cli.md#passwords-and-expiration) — protect a link or [manage an existing publication](cli.md#manage-existing-links).
- [Publication recovery](cli.md#recover-a-publication) — check the outcome of a tracked upload after a disconnect.
- [Authentication](authentication.md) — browser login, credential storage, Service Tokens and instance selection.
- [MCP guide](mcp.md) — connect an agent over remote HTTP or local stdio.
- [Publishing Skill](skill.md) — give an agent instructions for using the CLI or MCP tools.
- [Markdown compatibility](markdown.md) — supported syntax, images, reading controls and rendering processing limits.
- [Example documents](examples/) — source files to read or publish on your instance.

## Instance operations

- [Self-hosting](self-hosting.md) · [简体中文](zh-CN/self-hosting.md) — configure and deploy API and Viewer Workers.
- [Deployment operations](deployment.md) · [简体中文](zh-CN/deployment.md) — Workers Builds, rollout verification, recovery and CLI releases.
- [Migration notes](migrations.md) — historical default-domain changes and moving an existing instance to Access.
- [Changelog](../CHANGELOG.md) — release history and version-specific upgrade notes.

## Development and design

- [Contributing](../CONTRIBUTING.md) — repository structure, local development and the complete CI checks.
- [Documentation checks](../CONTRIBUTING.md#documentation-checks) — offline link, release and upload-limit validation with `pnpm docs:check`.
- [Architecture (简体中文)](architecture.md) — components, storage and design decisions.
- [Publish protocol (简体中文)](protocol.md) — request formats, validation, errors and immutable commits.
- [Security model (简体中文)](security.md) — publication authorization, capability URLs and rendering defenses.
- [Security policy](../SECURITY.md) — report a vulnerability privately.

Quick start, CLI, authentication, Markdown, self-hosting, deployment and migration guides are available in English and Chinese, with a language link at the top of each page. MCP, Skill, contributing and release history remain in English. Browse the [中文文档导航](zh-CN/README.md) for Chinese guides.
