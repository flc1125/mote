---
name: mote
description: Publish Markdown, standalone HTML or a static site with Mote and return its URL. Use when the user asks to publish or share content online, or explicitly update an existing Mote site. Local reading, editing, building and previewing alone do not require publishing.
---

# Mote 发布

只在用户要求上线或生成分享链接时发布。使用已配置的 Mote 实例和它的 CLI 或 MCP，保留用户的自托管设置。不要自己实现上传逻辑。只要求阅读、改稿、构建或本地预览时，到此为止。

发布前确认内容适合公开分享。**持有链接即可访问**，Site 中的 JavaScript 会按原样运行。不要发布凭据、企业机密或未经检查的项目目录。检查构建产物中是否含配置、调试文件、私有数据或多余文件。

## 如何发布

先看 MCP 的工具列表，按来源选择。远程 MCP 只接收文本，支持 Site 的实例才提供 `publish_html`。文件和目录使用能访问目标路径的本地 stdio 或 CLI。缺少工具时核对实例和客户端版本，不切换实例或把路径交给远程服务。

| 内容                          | MCP 工具和参数                                 | CLI 示例                   |
| ----------------------------- | ---------------------------------------------- | -------------------------- |
| 对话中的 Markdown，无本地图片 | `publish_markdown`，传 `markdown`，可选 `name` | 保存为文件后按下一行发布   |
| 本地 Markdown 及其图片        | 本地 `publish_markdown_file`，传 `path`        | `mote report.md --json`    |
| 自包含的 HTML 文本            | `publish_html`，传 `html`                      | 保存为单文件后按下一行发布 |
| 单个 HTML 文件                | 本地 `publish_html_file`，传 `path`            | `mote page.html --json`    |
| 多页站点或带本地资源的 HTML   | 本地 `publish_site`，传构建目录的 `path`       | `mote ./dist --json`       |

- Markdown 文件按原位置解析相对图片路径。需要临时落盘时，保留图片与文档的相对位置。CLI 和本地文件工具会校验、去重并上传图片，保留远程图片 URL，不会自动发布链接指向的其他文档。
- HTML 文本和单文件只发布为 `index.html`。有本地 CSS、JS、字体、图片或子页面时，发布根目录含 `index.html` 的完整静态产物。检查隐藏文件等排除项，不能使用软链接。本地工具若报告排除项，向用户说明哪些文件未上传，避免泄露敏感路径。

## 新建和更新

- Markdown 不可变。改稿后再次发布会得到新 URL。
- 新建 Site 时省略 `siteId`。仅当用户明确要求更新指定站点，且已核实同一实例的固定地址或上次返回的 `siteId` 时，才把该 ID 传给任一 Site 工具，或执行 `mote ./dist --site "$SITE_ID" --json`。目标不明确时先询问。不能用预览地址、版本 ID 或文档 ID 代替。
- 更新会在固定地址**完整替换**当前版本。未提供的文件不再可用。用单文件替换目录前确认用户希望移除其余文件。同一空间中不同发布凭据可接续更新。更新失败时保留指定目标，禁止省略 ID 改为新建。

## Markdown 内容兼容性

- 支持常用 Markdown、表格、任务列表、脚注、GitHub 风格 Alerts，以及指定语言的代码高亮。
- 数学公式支持 TeX 子集；`mermaid` 代码块支持六类静态图表子集，每篇最多尝试渲染四个图表。无效、不支持或超出预算的内容可能显示为源码，发布成功不代表所有扩展语法均已渲染。
- HTML 仅允许安全子集，不执行脚本、MDX 或交互嵌入。不支持上传或直接嵌入原始 SVG；Mote 生成的图表 SVG 经独立清理，可以显示。
- 发布复杂公式或图表后，检查实际页面的公式、连线、标签和图片；未经检查，不声称渲染效果已验证。

需要详细语法或限制时，查看[兼容性说明](https://github.com/flc1125/mote/blob/main/docs/markdown.md)及[在线案例](https://mote.pub/PBqEnukxpQrkamSi)。自托管实例的支持范围取决于部署版本。

## 如何处理返回的 URL

读取 MCP 的 `structuredContent` 或 CLI 的 JSON。Markdown 返回 `id`、`url`，Site 返回 `siteId`、`url`、`deploymentId`、`version`。将成功返回的 URL 原样交给用户一次，Site 另附站点 ID 和版本号，便于后续更新。不要猜测预览链接或把私密地址写入日志、提交或第三方服务。

页面的禁止索引指令不能控制访问。停用后已下载的副本仍可能存在。Viewer 升级可能影响 Markdown 呈现，远程资源取决于来源站点。

## 限制（发布前自检）

- 每次 Site 发布最多 200 个文件（含入口），单文件 ≤ 10 MiB，整包 ≤ 20 MiB。按路径逐项累计，文本按 UTF-8 字节计算。

- Markdown ≤ 2 MiB；单张图片 ≤ 10 MiB；上传资产 ≤ 50；整个包 ≤ 20 MiB。1 MiB = 1,048,576 字节，CLI 按内容去重后计数，远程图片不计入
- Markdown 图片格式为 png / jpeg / webp / gif / avif（**不支持 SVG**）
- 超出限制时如实告诉用户哪一项超限，不要自行删减内容

## 常见错误

- 登录失效：引导用户针对同一实例完成交互登录；用户已明确要求协助登录时，按授权范围继续。不因发布失败擅自发起浏览器登录、不读取其他客户端的凭据、不切换回旧 token。具体步骤见[鉴权说明](https://github.com/flc1125/mote/blob/main/docs/authentication.md)；
- `no publish token configured`：确认实例的鉴权模式。静态模式需要实例管理员提供 token；Access 实例需要 OAuth 登录或显式机器模式，不能把 Cloudflare 管理 API token 当发布密钥；不自行生成凭据；
- 机器模式：需要显式 `MOTE_AUTH_MODE=service` 及目标匹配的 `MOTE_SERVICE_API_URL`、`MOTE_SERVICE_CLIENT_ID`、`MOTE_SERVICE_CLIENT_SECRET`。缺失或无效时停止，不用用户登录态替代；
- 遇到版本冲突时先核对当前版本和用户意图。超时、5xx 或结果未知时停止，说明可能已生成文档、站点或版本，禁止自动重试。保留脱敏错误、发生时间和实例地址，请所有者在后台核对。仅当用户了解重复发布风险并明确要求时才重发。
- `asset not found: <path>`：Markdown 引用的本地图片不存在，提醒用户检查相对路径；
- `unsupported image type`：引用了 SVG 等不支持格式，建议用户转换为 png/webp 后重试。
