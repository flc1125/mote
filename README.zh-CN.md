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
  发布 Markdown 或静态站点，在原网址持续更新。
</p>

<p align="center">
  <a href="https://github.com/flc1125/mote/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/flc1125/mote/ci.yml?branch=main&style=flat-square" alt="CI"></a>
  <a href="https://www.npmjs.com/package/mote-cli"><img src="https://img.shields.io/npm/v/mote-cli?style=flat-square" alt="npm"></a>
  <a href="https://www.npmjs.com/package/mote-cli"><img src="https://img.shields.io/npm/dm/mote-cli?style=flat-square" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="License: MIT"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A5%2020.19.0-brightgreen?style=flat-square" alt="Node ≥ 20.19.0"></a>
</p>

<p align="center">
  <a href="#-快速开始">快速开始</a> •
  <a href="https://mote.pub/MxNfTmvTNxMnrbkU">在线示例</a> •
  <a href="docs/zh-CN/README.md">文档导航</a> •
  <a href="docs/zh-CN/self-hosting.md">自托管</a> •
  <a href="README.md">English</a>
</p>

---

## ✨ 特性

- 🔒 **Markdown 版本**。默认新建独立链接。实例启用[文档版本管理](docs/zh-CN/cli.md#markdown-版本管理)后，可同址更新正文和图片、查看历史和回滚。
- 🌐 **静态站点**。启用 Site 的实例支持发布 HTML、CSS、JavaScript 和静态资源，并在随机分配的固定子域名下持续更新。
- 🔑 **分享权限**　默认凭链接阅读，已启用的实例可以为每篇 Markdown 或每个 Site 单独设置[密码和有效期](docs/zh-CN/cli.md#访问密码与分享有效期)
- 🔗 **[管理已有链接](docs/zh-CN/cli.md#管理已有链接)** — 在启用管理的实例上，本人可用 CLI 或 MCP 更换站点子域名、改密、撤销读者会话和续期
- 🖼️ **本地图片**：自动上传、按内容去重，公开 URL 不泄露原始文件名
- ⚡ **服务端渲染**。Markdown 可仅使用 Workers 和 R2，托管模式另用 D1 维护发布目录。
- 🤖 **Agent 友好**：CLI `--json` 输出，另有远程与本地 MCP server

页面能否持续访问，取决于实例和存储是否正常运行。Viewer 更新可能改变呈现效果，远程图片依赖其来源站点。搜索引擎指令不构成访问控制，也不能保证页面不会被收录。

## 🚀 快速开始

可以从终端、AI Agent 或两者同时使用 Mote——选择适合你工作流的方式。

### CLI

准备 Node.js 20.19.0 或更新版本，并确认你已获准向 `https://mote.pub` 发布。创建 `hello.md`，写入 `# Hello, Mote`，然后在文件所在目录运行：

```bash
npm install -g mote-cli
mote login
mote hello.md
```

```text
Published:

https://mote.pub/7Vk3mQ9x2NFaP4Ls
```

<sub>在线示例 → [包含图片、表格与代码的项目周报](https://mote.pub/MxNfTmvTNxMnrbkU) · [Markdown 源文件](docs/examples/weekly-report.md)</sub>

打开返回的 URL 即可阅读页面。上方 URL 仅展示输出格式，普通发布 Markdown 会生成新 ID。

要继续使用刚分享的地址，请在已启用 [Markdown 版本管理](docs/zh-CN/cli.md#markdown-版本管理)的实例上使用 `mote-cli` 0.11.0 或更新版本，通过本人 OAuth 登录。从自己的回执或后台核对文档 ID，赋给 `DOC_ID`。

```sh
mote doc link hello.md "$DOC_ID"  # 在本地关联已有文档
mote doc versions hello.md        # 核对当前版本
mote hello.md --update            # 修改文件后，替换原链接的正文和图片
```

新文件可用 `mote report.md --link` 一次完成发布和关联。请勿将 `.mote/documents.json` 提交到 Git。

需要选择实例或了解登录步骤？见[首次发布教程](docs/zh-CN/quick-start.md)。自有 Access 实例使用 `mote login --api https://mote.example.com --auth-mode oauth` 登录；实例选择和其他鉴权模式见[鉴权指南](docs/zh-CN/authentication.md)。

完整参数、配置、脚本用法及源码安装见 [CLI 参考](docs/zh-CN/cli.md)。

### MCP

将 Agent 接入远程 MCP endpoint——在 Access 实例上通过 OAuth 鉴权：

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

发布本地文件或目录时，将 MCP 客户端的命令设为 `"command": "mote"`，参数设为 `"args": ["mcp"]`。本地工具和远程文本工具的用法见 [MCP 指南（英文）](docs/mcp.md)。

### Skill

教 Agent 何时、如何用 Mote 发布：

```bash
npx skills add flc1125/mote
```

[Skill（英文）](docs/skill.md) 指导 Agent 使用已有的 CLI 或 MCP 工具。安装 Skill 不会同步升级 CLI 或 MCP。

## 🌐 静态站点

已启用[自定义子域名](docs/zh-CN/cli.md#自定义子域名)的实例可用 `mote ./dist --subdomain weekly --json` 新建带别名的站点。已有站点可由本人在后台绑定。两个地址始终指向同一版本。

安装 [CLI](docs/zh-CN/cli.md) 并登录已启用 Site 的实例。首次发布构建目录后，用返回的站点 ID 更新同一网址。

```bash
mote ./dist --json
# 要替换该站点时，将上次返回的 siteId 赋给 SITE_ID。
mote ./dist --site "$SITE_ID" --json
```

单个 HTML 文件会成为 `index.html`。如需本地资源，请发布根目录含 `index.html` 的完整构建目录。站点按原样运行脚本，分享前请检查文件。更新时固定链接不变，整包替换，入口和每个路径都计入限额。所有者可在后台管理链接、回滚版本。上传仍通过 CLI 或 MCP。

### 检查站点、预览改动与找回发布结果

以下 CLI 和本地 MCP 功能需要 [`mote-cli` 0.10.0 或更新版本](CHANGELOG.md)。升级后重启 `mote mcp` 并刷新工具列表。使用远程 MCP 时，通过 `tools/list` 核对可用工具。私有草稿和发布结果恢复还需要实例支持。

- **上传前**，用 `mote site check ./dist` 离线检查本地资源。可通过[项目关联](docs/zh-CN/cli.md#本地站点检查与项目关联)记住已有站点，更新时仍需明确指定目标。
- **替换正式版本前**，通过[私有草稿](docs/zh-CN/cli.md#site-私有草稿)让本人预览新快照。草稿上线前，读者看到的仍是当前版本。
- **提交后断线**，对已追踪的 Markdown 或 Site 上传[查询原操作](docs/zh-CN/cli.md#发布结果查询)。待核对列表为空不能证明失败，结果不明时不要重复提交。

## 📝 Markdown 支持

- 表格、任务列表、提示块、折叠提示块和内容标签页。
- 代码标题与行高亮，以及图片尺寸与图注。
- 文本高亮、定义列表、缩写、脚注和中文加粗兼容。
- 数学公式，以及受处理限额约束的 Mermaid 图表子集。

服务端渲染的正文在无 JavaScript 时仍可阅读。固定脚本增强目录与标签导航、代码复制、图片查看及脚注预览，并受 CSP 限制。文档内容不能执行脚本。

[兼容性说明与限制](docs/zh-CN/markdown.md) · [在线兼容性案例](https://mote.pub/PBqEnukxpQrkamSi) · [Markdown 源文件（英文）](docs/examples/markdown-compatibility.md)

## 🏠 自托管

在 Cloudflare 部署自己的实例：[自托管指南](docs/zh-CN/self-hosting.md)，其中包含免费额度与容量说明。

## 📏 限制

| 项             | 限制                           |
| -------------- | ------------------------------ |
| Markdown       | ≤ 2 MiB                        |
| 单个图片       | ≤ 10 MiB                       |
| 整个文档包     | ≤ 20 MiB                       |
| 上传资产数量   | ≤ 50                           |
| 支持的图片格式 | png / jpeg / webp / gif / avif |
| Site 单文件    | ≤ 10 MiB                       |
| Site 整包      | ≤ 20 MiB                       |
| Site 文件数    | ≤ 200                          |

1 MiB = 1,048,576 字节。Markdown 发布时，CLI 按内容去重后计算资产数量，远程图片不计入。文档包大小为 Markdown 与已上传图片的字节数之和，详见[精确限额](docs/protocol.md#大小与数量限额)。

Markdown 不支持上传 SVG 图片或直接嵌入 SVG。Mermaid 图表使用单独净化的静态 SVG。

## 📚 文档

- [文档导航](docs/zh-CN/README.md) · [首次发布教程](docs/zh-CN/quick-start.md)
- [CLI 参考](docs/zh-CN/cli.md) · [鉴权指南](docs/zh-CN/authentication.md) · [MCP 指南（英文）](docs/mcp.md) · [Skill（英文）](docs/skill.md) · [Markdown 兼容性](docs/zh-CN/markdown.md)
- [自托管指南](docs/zh-CN/self-hosting.md) · [部署操作手册](docs/zh-CN/deployment.md)
- [架构](docs/architecture.md)
- [发布协议](docs/protocol.md)
- [安全模型](docs/security.md)
- [迁移记录](docs/zh-CN/migrations.md) · [Changelog（英文）](CHANGELOG.md)
- [贡献指南（英文）](CONTRIBUTING.md) · [漏洞报告政策](SECURITY.md#中文)

> Cloudflare Workers Builds 随 `main` 自动部署生产环境，随 `develop` 自动部署测试环境。每个环境的 API、Viewer、Admin 和 Site [独立构建](docs/zh-CN/deployment.md#workers-builds-预期设置)。禁止从 `develop` 合并到 `main`。稳定版本标签触发 CLI 和 GitHub Release 发布。

## 📄 License

Mote 基于 [MIT License](LICENSE) 发布。
