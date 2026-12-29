# 密码与分享有效期

## 新建时一次提交全部限制

必须确认 CLI 支持相应创建选项，或 MCP 提供对应的 `publish_*_with_access`。缺少能力或保护回执异常时停止。不能先公开发布再补设密码。受限创建工具只用于新建，不接收 `siteId`。

| 用户要求                 | 创建时 CLI 选项                                         | MCP 的 `access.passwordMode` | 预期 `access.mode` |
| ------------------------ | ------------------------------------------------------- | ---------------------------- | ------------------ |
| 只限时                   | 仅指定期限                                              | `none`，必须指定期限         | `link`             |
| 同意先锁定，稍后本人设密 | `--lock-until-set`                                      | `pending`                    | `pending`          |
| 本人立即输入自选密码     | 本人交互使用 `--password`                               | 不支持                       | `password`         |
| 生成随机密码             | 本人在交互终端用 `--generate-password`，不能带 `--json` | `generate`，须获明确许可     | `password`         |

例如用户要新建 `weekly`，七天后过期，稍后本人设密。以下 CLI 与本地 MCP 二选一。MCP 示例是 `tools/call` 的 `params`，替换实际路径。

```sh
mote ./dist --subdomain weekly --lock-until-set --expires-in 7d --json
```

```json
{
  "name": "publish_site_with_access",
  "arguments": {
    "projectRoot": "/project",
    "path": "/project/dist",
    "subdomain": "weekly",
    "access": { "passwordMode": "pending", "expiresIn": "7d" }
  }
}
```

核对回执的 `access.mode` 和 `access.expiresAt`（UTC 或 `null`）。`pending` 表示当前无法阅读，提醒本人在 Admin 完成设密。锁定期间仍计时。密码验证后读者最多保持登录 24 小时，不超过分享截止时间。

## 一键访问链接

**完整链接就是访问凭据，持有者能打开、重复使用和转发。** 签发前说明完整链接会进入对话和工具历史。只要求密码、只同意展示密码或要求分渠道告知时，不附加一键链接。只要一键链接且拒绝将密码写入工具历史时，先由本人私下设密，再按已有作品签发。不能代收或代输自选密码。

### 新建并交付

核对本人 OAuth、目标实例、工具的 `access.shareLink`、`shareUrl`、`shareLinkExpiresAt` 字段和[发布恢复](recovery.md)。只在获准同时生成随机密码和交付一键链接时，默认用同一次受保护发布返回两者。使用本次留存的全新 `operationId`。能力不明、身份不符或追踪不可用时停下。

内联 Markdown、HTML 分别用 `publish_markdown_with_access`、`publish_html_with_access`。本地 Markdown 文件、HTML 文件和目录分别用 `publish_markdown_file_with_access`、`publish_html_file_with_access`、`publish_site_with_access`。下例只展示 `arguments` 里的访问参数，作品有效七天，一键链接只用一天。

```json
{
  "access": {
    "passwordMode": "generate",
    "expiresIn": "7d",
    "shareLink": true,
    "shareLinkExpiresIn": "24h"
  }
}
```

- 链接默认跟随作品截止，也可指定 `shareLinkExpiresIn` 或 `shareLinkExpiresAt`，不能晚于作品截止。读者单次会话最长 24 小时，受两个截止时间限制。
- 本人也可在交互终端运行 `mote report.md --password --share-link --share-link-expires-in 24h`，随机设密时换成 `--generate-password`。禁止管道、重定向和 `--json`。不要替本人用非交互 CLI 捕获凭证。`--link` 只记住本地关联。
- 交付前按[验收指引](verification.md)核对原地址、凭证和两个期限。旧版创建、仅随机设密、更新、回滚和草稿不签发一键链接。

### 已有设密作品

按[管理指引](management.md)核实原网址、有效密码保护和目标 ID。再用 `get_share_link_status` 或 `mote access share-link show <目标> --json` 单独查询。仅查询时到此为止。核对 `status`（`none`、`active`、`expired` 或 `revoked`）、`followsPublication`、实际 `expiresAt`、`issuedAt`、可执行 `actions` 和 `revision`。两次查询的修订号不一致时重新核实，不能自动写入。

| 目的                                             | MCP 工具            | CLI 子命令                             |
| ------------------------------------------------ | ------------------- | -------------------------------------- |
| 无有效链接时签发                                 | `create_share_link` | `mote access share-link create <目标>` |
| 重新生成，让旧链接和对应会话失效                 | `rotate_share_link` | `mote access share-link rotate <目标>` |
| 撤销泄露的链接及对应会话，保留密码和独立密码会话 | `revoke_share_link` | `mote access share-link revoke <目标>` |

MCP 传 `kind` 和 `id`，写入再带已审阅的 `revision`。签发和重新生成另需 `allowShareLinkInChat: true`，仅在本人同意链接进入对话及工具历史后使用。每份作品最多一条有效链接，重新生成前明确告知旧链接和对应会话将失效。可选 `expiresIn` 或 `expiresAt` 只管链接期限，重新生成时省略则保留原跟随方式或独立截止时刻。管理回执用 `expiresAt` 核对实际期限，核对 `kind`、`id`、递增的修订号和新状态。不会返回密码。

CLI 的 `<目标>` 为 `site "$SITE_ID"` 或 `document "$DOC_ID"`。签发和重新生成由本人在交互终端确认，可选 `--expires-in` 或 `--expires-at`。非交互撤销需 `--if-revision <n> --yes`。撤销全部读者会话仍允许一键链接再次授权。改密、移除密码、停用或作品到期会永久作废旧链接。更新、回滚、上线草稿或改名不改变一键链接，访问始终指向当前正式内容。

## 已有内容

先按管理指引读设置并确认动作。更新 Site 内容使用普通入口和核实过的 ID，沿用原策略。用户要求先加保护再更新时，先核对保护回执再上传。

- 本人私下用 Admin 或交互 CLI 输入自选密码。不向用户索取密码，不把密码放进参数、MCP、文件、日志、URL 或提交。已有密码时直接重设，不能先移除保护。仅需重新验证时撤销读者会话，不改密码。
- 用户明确同意密码进入对话和工具历史后，MCP 才能生成。只生成密码时，新建传 `access.passwordMode: "generate"` 和所需期限。管理调用 `set_publication_password` 时，在 `arguments` 顶层传 `kind`、`id`、`revision`、`passwordMode: "generate"` 和 `allowPasswordInChat: true`。
- 仅从 `structuredContent.generatedPassword` 单独交付一次，不贴完整响应。丢失后无法找回，重新生成需另获授权。拒绝在对话中显示密码时，由本人私下设置。仅在本人接受稍后设密、当前无密码且允许锁定时才用 `pending`，管理调用不传生成授权字段。

## 计算截止时间

- “从现在起七天”用 `--expires-in 7d` 或 `expiresIn: "7d"`。相对时长为正整数加 `m`、`h` 或 `d`，从本次发布或保存时算起。
- “在原期限上再加七天”且尚未过期时，先读原截止时间，再加七天并提交绝对时间。用 `--expires-at` 或 `expiresAt`，取带时区的未来 RFC 3339 时间，例如 `2030-01-08T18:00:00+08:00`。
- 两种时间参数互斥。起点、时区或是否重新开放不明确时先确认。未提期限时，新建省略，更新保留。到期、停用和待设密可同时存在，续期不能消除其余限制。
