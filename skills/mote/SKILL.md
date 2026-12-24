---
name: mote
description: Publish Markdown, HTML or a static build with Mote. Manage existing Mote links by ID. Use for publishing, Site updates, subdomain changes, password resets, reader session revocation and expiry. 适用于发布文档或站点、同址更新、绑定或更换子域名、设密、撤销读者会话和续期。仅本地预览或编辑时不发布。
---

# Mote 发布与链接管理

只在用户要求上线、生成分享链接或更新已有站点时发布。仅要求改稿、构建、配置工具或本地预览时，不要上传。使用用户指定或已配置的 Mote 实例和官方 CLI 或 MCP，保留自托管设置，不自行实现上传逻辑。

发布前确认内容适合公开分享。**默认持有链接即可访问**，Site 中的 JavaScript 会按原样运行。不要发布凭据、企业机密或未经检查的项目目录。检查构建产物中是否含配置、调试文件、私有数据或多余文件。

## 选择发布入口

- 已连接 MCP 时查看可用工具。远程 MCP 只接收文本，启用 Site 的实例才提供 `publish_html`。本地文件和目录用能读取该路径的本地 MCP 或 CLI。
- `mote-cli` 从 0.9.0 起支持 Site 和本地 MCP，从 0.9.1 起支持自定义子域名、密码和有效期。用 `mote --version` 和 `mote --help` 检查 CLI，用 `tools/list` 检查 MCP。实例也需要启用相应功能。旧版缺少 `--site` 时仍可发布普通 Markdown。遇到 HTML 或目录，改用同实例的 Site 工具或提示升级，避免当成 Markdown 上传。
- 配置本地 MCP 时，客户端启动命令为 `mote`，参数为 `["mcp"]`。`mote mcp` 会等待 stdio 请求，直接发布文件时用下表中的 CLI 命令。CLI 和本地 MCP 共用登录与配置，远程 MCP 由客户端单独授权。详见 [MCP 指南](https://github.com/flc1125/mote/blob/main/docs/mcp.md)。

## 管理已有链接

先核对实例、类型和发布回执中的 ID。只知道别名时请本人在后台查 Site ID。不要访问链接来查 ID，不猜测，不用预览地址或部署 ID。只改分享设置无需读取文件或重新发布。用 `mote access --help` 和 `tools/list` 检查支持情况，v0.9.1 的发布选项只能在新建时指定。没有管理权限或缺少工具时请本人在 Admin 操作。

先读设置，核对当前地址、状态、截止时间和 `actions`。通用工具用 `kind`（`document` 或 `site`）和 `id`，站点的 `id` 取发布回执的 `siteId`。子域名工具直接用 `siteId`。表中 `<目标>` 代表 `document "$DOC_ID"` 或 `site "$SITE_ID"`。

| 操作               | MCP 工具及额外参数                                   | CLI                                             |
| ------------------ | ---------------------------------------------------- | ----------------------------------------------- |
| 查设置             | `get_publication_settings`                           | `mote access show <目标> --json`                |
| 查名称，不占名     | `check_site_subdomain`，`subdomain`                  | `mote site subdomain check "$SITE_ID" weekly`   |
| 绑定或改名         | `set_site_subdomain`，`subdomain`                    | `mote site subdomain set "$SITE_ID" weekly`     |
| 解绑               | `remove_site_subdomain`                              | `mote site subdomain remove "$SITE_ID"`         |
| 设密或改密         | `set_publication_password`，`passwordMode`           | 本人执行 `mote access password set <目标>`      |
| 取消密码           | `remove_publication_password`                        | `mote access password remove <目标>`            |
| 撤销会话，保留密码 | `revoke_publication_sessions`                        | `mote access sessions revoke <目标>`            |
| 设置截止时间       | `set_publication_expiry`，`expiresIn` 或 `expiresAt` | `mote access expiry set <目标> --expires-in 7d` |
| 取消期限           | `clear_publication_expiry`                           | `mote access expiry clear <目标>`               |

- 仅执行明确指定的操作。改名或解绑会使旧别名失效，移除密码或续期可能重新开放访问。不能从“更新页面”推断这些要求。延期七天且原期限尚未到时，按原截止时间加七天传 `expiresAt`。从现在起七天才传 `expiresIn: "7d"`。意图、时区或是否重新开放不清楚时先确认。
- 自选密码由本人在 CLI 隐藏输入或后台设置，不向用户索要。明确同意先锁定时可用 `pending`，告知本人完成设密前无法阅读。已有密码时直接重设。仅在用户明确允许密码进入对话和工具历史后，用 `generate` 及 `allowPasswordInChat: true`，从 `structuredContent.generatedPassword` 单独交付一次。丢失后无法找回，重新生成需再次授权。
- 每次 MCP 写入带刚读到的 `revision`。非交互 CLI 写入显式传 `--if-revision <n> --yes --json`。多项操作先加保护，再改名或续期，逐次使用实际回执的修订号。核对 `changed`、`state`、`expired` 和 `access` 后再报告新地址与读者限制。停用、到期和待设密可同时存在。
- 冲突、断线或回执不明时立即停止，只重新查询，列出已完成、待核对和未执行的操作。重新核对意图后才可继续。不得自动重试、回退、换账号或改为新建。仅凭仍是 `password` 模式无法确认改密成功。

## 新建时的密码与分享有效期

- 用户要求设密或限制期限时，先确认 CLI 帮助支持相应选项，或 MCP 提供对应的 `_with_access` 工具。缺失、失败或回执不明确就停止，不能去掉限制改发公开链接。
- 新建时一次提交内容和全部访问限制。更新站点用普通工具和 `siteId`，保留现有权限。如果用户要求先改变权限再更新内容，核对变更回执后再上传。
- 期限从发布时起算，待设密期间也计时。相对时长用 `--expires-in 7d` 或 `expiresIn`，绝对截止时间用 `--expires-at` 或 `expiresAt`，二选一。绝对时间使用带时区的 RFC 3339，时区或截止时间不明确时先确认。未要求期限时省略。读者验证后最多记住 24 小时，且不会超过分享期限。
- 默认让本人在后台设密，避免密码进入对话。需要立即使用自选密码时，由本人在交互终端用 `--password` 输入。不要通过 MCP 传入自选密码，也不要把密码写入参数、日志或链接。

| 新建时的要求 | CLI 示例                                                | MCP 的 `access.passwordMode`       | 应收到的 `access.mode` |
| ------------ | ------------------------------------------------------- | ---------------------------------- | ---------------------- |
| 仅限时       | `mote report.md --expires-in 7d --json`                 | `none`，必须同时指定期限           | `link`                 |
| 本人稍后设密 | `mote report.md --lock-until-set --json`                | `pending`                          | `pending`              |
| 生成密码     | 本人在交互终端用 `--generate-password`，不能加 `--json` | `generate`，需明确允许密码进入对话 | `password`             |

核对回执中的模式和 `access.expiresAt`（UTC 时间或 `null`），向用户说明实际访问条件。`pending` 要说明目前无法阅读，仍需本人在后台设密。`generate` 仅在明确获准后从 `structuredContent.generatedPassword` 单独交付一次，提醒工具历史可能保留密码。

## 按内容选择工具

| 内容                          | 普通 MCP 工具和参数                            | 设密或限时新建，另传 `access`       | 普通 CLI 示例              |
| ----------------------------- | ---------------------------------------------- | ----------------------------------- | -------------------------- |
| 对话中的 Markdown，无本地图片 | `publish_markdown`，传 `markdown`，可选 `name` | `publish_markdown_with_access`      | 保存为文件后按下一行发布   |
| 本地 Markdown 及其图片        | 本地 `publish_markdown_file`，传 `path`        | `publish_markdown_file_with_access` | `mote report.md --json`    |
| 自包含的 HTML 文本            | `publish_html`，传 `html`                      | `publish_html_with_access`          | 保存为单文件后按下一行发布 |
| 单个 HTML 文件                | 本地 `publish_html_file`，传 `path`            | `publish_html_file_with_access`     | `mote page.html --json`    |
| 多页站点或带本地资源的 HTML   | 本地 `publish_site`，传构建目录的 `path`       | `publish_site_with_access`          | `mote ./dist --json`       |

例如，用户要求把构建目录发到新子域名 `weekly`、七天后过期、本人稍后设密。CLI 用 `mote ./dist --subdomain weekly --lock-until-set --expires-in 7d --json`。如果选择本地 MCP，只调用一次 `publish_site_with_access`，将以下内容放入 `params.arguments`，替换实际路径。

```json
{
  "path": "/absolute/path/to/dist",
  "subdomain": "weekly",
  "access": { "passwordMode": "pending", "expiresIn": "7d" }
}
```

- Markdown 文件按原位置解析相对图片路径。需要临时落盘时，保留图片与文档的相对位置。CLI 和本地文件工具会校验、去重并上传图片，保留远程图片 URL，不会自动发布链接指向的其他文档。
- HTML 文本和单文件只发布为 `index.html`。有本地 CSS、JS、字体、图片或子页面时，发布根目录含 `index.html` 的完整静态产物。目录名恰好是 `mcp` 时，使用 `mote ./mcp --json` 或 `mote publish mcp --json`。
- 本地 MCP 的 `path` 优先用绝对路径。检查隐藏文件等排除项，不能使用软链接。本地工具若报告排除项，向用户说明哪些文件未上传，避免泄露敏感路径。CLI 的 `--json` 结果不含排除清单，不要为查看进度重复发布。

## 新建和更新

- 仅在用户明确要求新建并指定子域名时申请。先确认 CLI 帮助中有 `--subdomain` 或 MCP 工具声明了 `subdomain`。例如 `mote ./dist --subdomain weekly --json`，MCP 把 `"subdomain": "weekly"` 和 `path` 或 `html` 一起放在 `params.arguments`。只传前缀，不能同时传站点 ID。
- 别名易被猜到。名称不可用或服务端不支持时停止，不擅自换名或去掉参数重试。更新时只使用已确认的 `siteId`。用户只给别名且没有可靠的对应 ID 时，先请本人在后台核对。已有站点改名使用上方管理工具。
- Markdown 不可变。改稿后再次发布会得到新 URL。
- 新建 Site 时省略 `siteId` 和 `--site`。只有用户明确要求更新指定站点时，才使用上次返回的 `siteId` 或已核实的固定网址 `https://<siteId>.<实例域名>/` 中的站点 ID。核对实例，目标不明确时先询问。不能用预览地址、部署 ID 或文档 ID 代替。
- 更新会在固定地址**完整替换**当前版本。未提供的文件不再可用。用单文件替换目录前确认用户希望移除其余文件。同一空间中不同发布凭据可接续更新。更新失败时保留指定目标，禁止省略 ID 改为新建。

把新版构建目录发到原网址时，选择一种方式，只发布一次。

- CLI 使用 `mote ./dist --site "$SITE_ID" --json`，其中 `SITE_ID` 是已核实的站点 ID。
- 本地 MCP 调用 `publish_site`，把 `siteId` 和 `path` 一起放在 `params.arguments` 内。将下面的示例路径和 ID 替换成实际值。

```json
{ "path": "/absolute/path/to/dist", "siteId": "<siteId>" }
```

用 `publish_html` 更新单页时也把 `siteId` 与 `html` 放在一起。成功后核对返回的站点 ID 和固定网址。预览、回滚、停用或恢复由所有者在对应实例后台操作。

## Markdown 内容兼容性

- 支持常用 Markdown、表格、任务列表、脚注、GitHub 风格 Alerts，以及指定语言的代码高亮。
- 数学公式支持 TeX 子集；`mermaid` 代码块支持六类静态图表子集，每篇最多尝试渲染四个图表。无效、不支持或超出预算的内容可能显示为源码，发布成功不代表所有扩展语法均已渲染。
- Markdown 中的 HTML 仅允许安全子集，不执行脚本、MDX 或交互嵌入。不支持上传或直接嵌入原始 SVG。Mote 生成的图表 SVG 经独立清理，可以显示。
- 发布复杂公式或图表后，检查实际页面的公式、连线、标签和图片；未经检查，不声称渲染效果已验证。

需要详细语法或限制时，查看[兼容性说明](https://github.com/flc1125/mote/blob/main/docs/markdown.md)及[在线案例](https://mote.pub/PBqEnukxpQrkamSi)。自托管实例的支持范围取决于部署版本。

## 如何处理返回的 URL

读取 MCP 的 `structuredContent` 或 CLI 的 JSON。Markdown 返回 `id`、`url`，Site 返回 `siteId`、`url`、`deploymentId`、`version` 和可选的 `customUrl`。优先分享 `customUrl`，否则分享 `url`。将成功返回的 URL 原样交给用户一次，Site 另附站点 ID 和版本号，便于后续更新。不要猜测预览链接或把私密地址写入日志、提交或第三方服务。

页面的禁止索引指令不能控制访问。停用后已下载的副本仍可能存在。Viewer 升级可能影响 Markdown 呈现，远程资源取决于来源站点。

## 限制（发布前自检）

- 每次 Site 发布最多 200 个文件（含入口），单文件 ≤ 10 MiB，整包 ≤ 20 MiB。按路径逐项累计，文本按 UTF-8 字节计算。支持 HTML、CSS、JS、MJS、JSON、WOFF、WOFF2 和下列图片格式。
- Markdown ≤ 2 MiB，单张图片 ≤ 10 MiB，上传资产 ≤ 50，整个包 ≤ 20 MiB。1 MiB = 1,048,576 字节。CLI 按内容去重后计数，远程图片不计入。
- 支持 PNG、JPEG、WebP、GIF 和 AVIF 图片文件。不能直接上传 SVG 文件。
- 超出限制时说明哪一项超限，不要自行删减内容。

## 常见错误

- 登录失效时，区分本地和远程授权。CLI 和本地 MCP 可在相同环境中用 `mote auth status --offline --json` 核对实例，仅反映本地记录。自托管实例登录时显式指定 `mote login --api "$API_ORIGIN"`。仅在用户授权协助登录时发起浏览器登录，不读取其他客户端的凭据、不切换回旧 token。具体步骤见[鉴权说明](https://github.com/flc1125/mote/blob/main/docs/authentication.md)。
- 遇到 `no publish token configured` 时确认实例的鉴权模式。静态模式需要实例管理员提供 token。Access 实例需要 OAuth 登录或显式机器模式，不能把 Cloudflare 管理 API token 当发布密钥，不自行生成凭据。
- 机器模式需要显式 `MOTE_AUTH_MODE=service` 及目标匹配的 `MOTE_SERVICE_API_URL`、`MOTE_SERVICE_CLIENT_ID`、`MOTE_SERVICE_CLIENT_SECRET`。缺失或无效时停止，不用用户登录态替代。
- 遇到版本冲突时先核对当前版本和用户意图。超时、5xx 或结果未知时停止，说明可能已生成文档、站点或版本，禁止自动重试。保留脱敏错误、发生时间和实例地址，请所有者在后台核对。仅当用户了解重复发布风险并明确要求时才重发。
- 图片缺失时检查 Markdown 文件的相对路径。遇到不支持的图片格式时，可建议转换为 PNG 或 WebP。
