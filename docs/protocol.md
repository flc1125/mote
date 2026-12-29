# Mote 发布协议

> 本文定义 Upload API 协议。`@mote/protocol` 包是该协议的代码实现，CLI、MCP 与 Skill 共用同一协议；整体设计见[架构](architecture.md)。

## 总览

以下 Bearer 示例表示你自己的静态 token 部署，请替换示例域名。Access 模式使用相同的发布载荷与结果：OAuth 使用 opaque Bearer，机器使用 `CF-Access-Client-Id` / `CF-Access-Client-Secret`；Access 校验后由 Worker 验证签名断言。两种服务端模式不混用，配置见[鉴权指南](zh-CN/authentication.md)。

```text
POST https://mote.example.com/api/v1/publish
Authorization: Bearer <MOTE_TOKEN>
Content-Type: multipart/form-data
```

- 每个 Markdown 版本的原文和上传图片不可变。普通发布只创建新 ID 和 URL。启用[文档版本管理](#文档版本管理)后，只有本人可单独提交新版本或回滚。
- Document ID 与 Asset ID 均由**服务端**生成，客户端不得指定。
- R2 最后写入 `manifest.json`。托管写入还须成功提交 D1 记录才能对外可见（见[原子发布](architecture.md#r2-数据模型)）。

## 请求

### Multipart fields

| Field      | 类型   | 必填 | 说明                                    |
| ---------- | ------ | ---- | --------------------------------------- |
| `document` | file   | 是   | Markdown 文件（非空 UTF-8，≤ 2 MiB）    |
| `manifest` | string | 是   | 客户端 manifest（JSON，结构见下）       |
| `asset_N`  | file   | 否   | 第 N 个图片资产（N 从 0 开始，≤ 50 个） |

### 客户端 manifest

```json
{
  "version": 1,
  "entry": "README.md",
  "assets": [
    {
      "field": "asset_0",
      "references": ["./images/architecture.png"]
    },
    {
      "field": "asset_1",
      "references": ["./screenshots/demo.webp", "images/demo.webp"]
    }
  ]
}
```

| 字段                  | 说明                                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| `version`             | 固定为 `1`                                                               |
| `entry`               | 入口文件名（存入 R2 manifest 的 `source.name`）                          |
| `assets[].field`      | 对应 multipart 中的 `asset_N` 字段名，不得重复                           |
| `assets[].references` | 该资产在 Markdown 中的全部引用拼写（同一张图多种写法合并为一个资产上传） |

`entry` 必须为非空字符串，`assets` 必须为数组；每个资产的 `references` 必须是非空字符串组成的非空数组。每个 `field` 必须符合 `asset_N` 格式且不得重复，并存在对应的 multipart 文件，否则返回 `422 INVALID_DOCUMENT`。

### 大小与数量限额

大小按原始字节计量，不按字符串字符数计量。1 MiB = 1,048,576 字节：

| 项目                          | 限额     | 精确值                   |
| ----------------------------- | -------- | ------------------------ |
| Markdown                      | ≤ 2 MiB  | 2,097,152 字节           |
| 单个上传图片                  | ≤ 10 MiB | 10,485,760 字节          |
| 文档包（Markdown + 上传图片） | ≤ 20 MiB | 20,971,520 字节          |
| 上传资产条目                  | ≤ 50     | `manifest.assets.length` |
| 请求体 Content-Length 预检    | ≤ 21 MiB | 22,020,096 字节          |

文档包限额不含 multipart 边界、字段头和 manifest；Content-Length 预检为这些开销预留 1 MiB。该预检只根据收到的 Content-Length 提前拒绝，不能替代解析后的文档包验证。

CLI 与本地文件 MCP 会先按图片内容去重，再计算上传条目数。服务端按 manifest 条目校验，不替自定义客户端去重；远程 HTTP(S) 图片不下载、不计入上传字节与条目数。

### 完整请求示例：静态 token 实例

在一个新目录中创建最小文档，并使用已配置的 token 模式实例。通过自己的凭据配置将 `MOTE_TOKEN` 注入当前终端，替换示例中的 API origin：

```bash
mkdir mote-api-example
cd mote-api-example
printf '# Hello Mote\n\nPublished through the REST API.\n' > hello.md
export MOTE_API_URL="https://mote.example.com"

curl --fail-with-body --silent --show-error \
  --request POST \
  --header "Authorization: Bearer ${MOTE_TOKEN}" \
  --form 'document=@hello.md;type=text/markdown' \
  --form-string 'manifest={"version":1,"entry":"hello.md","assets":[]}' \
  "${MOTE_API_URL}/api/v1/publish"
```

由 curl 生成带 boundary 的 Content-Type，不手工设置 multipart 头。成功返回 `201` 和下文的 `{id,url}` JSON。此静态 token 示例不适用于生产 mote.pub 的 Access 鉴权。每次调用会生成新文档，结果不明确时先核对日志和返回值，再决定是否重新发布。

## 服务端处理

```text
1. 部署模式鉴权（token / Access 断言）   → 401，带 Origin 的非同源请求 → 403
2. Content-Length 预检（> 21 MiB 直接拒） → 413
3. Content-Type 必须 multipart/form-data → 415
4. multipart 解析                        → 400
5. document：非空、UTF-8                 → 422
6. manifest：JSON 解析 → 400；资产条目 > 50 → 413；其余结构错误 → 422
7. asset：对应文件缺失或不是文件 → 422；Magic Bytes 类型不支持 → 415（仅 png/jpeg/webp/gif/avif，SVG 拒绝）
8. 大小限额：Markdown ≤2 MiB / 单图 ≤10 MiB / 总 ≤20 MiB → 413
9. 生成 Document ID（16 字符 Base58），R2 冲突则内部重试（不对客户端返回 409）
10. 生成 Asset ID（12 字符 Base58）
11. 计算 SHA-256
12. 写入 R2：assets → document.md → manifest.json（最后）
13. 201 Created
```

第 6 步在遍历资产条目和读取图片字节之前检查数量，超限返回 `413 BUNDLE_TOO_LARGE`。此时 multipart 请求体已解析；数量超限优先于 manifest 的其他结构检查。

### R2 Bundle 结构

```text
documents/{document-id}/
├── document.md      # 原始 Markdown（不存预生成 HTML）
├── manifest.json    # 元数据 + commit marker
└── assets/{asset-id}
```

### 服务端 manifest（`manifest.json`）

```json
{
  "version": 1,
  "id": "7Vk3mQ9x2NFaP4Ls",
  "createdAt": "2026-09-03T06:00:00.000Z",
  "source": { "name": "README.md", "size": 48231, "sha256": "..." },
  "assets": [
    {
      "id": "Aq8K3pLm92Xq",
      "references": ["./images/architecture.png"],
      "contentType": "image/png",
      "size": 328291,
      "sha256": "..."
    }
  ]
}
```

上方服务端 manifest 中的哈希为展示而缩写；实际 `sha256` 为 64 字符小写十六进制字符串，`source.size` 和资产 `size` 均为存储字节数。

## 响应

### 201 Created

```json
{
  "id": "7Vk3mQ9x2NFaP4Ls",
  "url": "https://mote.example.com/7Vk3mQ9x2NFaP4Ls"
}
```

### 错误

统一结构：

```json
{
  "error": {
    "code": "INVALID_DOCUMENT",
    "message": "..."
  }
}
```

| HTTP | code                     | 触发条件                                                            |
| ---- | ------------------------ | ------------------------------------------------------------------- |
| 400  | `MALFORMED_REQUEST`      | multipart 无法解析、document 缺失或不是文件、manifest 缺失或非 JSON |
| 401  | `UNAUTHORIZED`           | 缺失、失效或与部署模式不符的发布凭据                                |
| 403  | `FORBIDDEN`              | REST 发布或远程 MCP 的 POST 请求带有不匹配的 Origin                 |
| 413  | `BUNDLE_TOO_LARGE`       | 超过任一大小/数量限额                                               |
| 415  | `UNSUPPORTED_MEDIA_TYPE` | 非 multipart 请求，或资产不是支持的图片类型                         |
| 422  | `INVALID_DOCUMENT`       | document 为空/非 UTF-8、manifest 结构错误、资产缺少对应文件         |
| 500  | `INTERNAL_ERROR`         | 服务端内部错误                                                      |

## 创建静态站点

`POST /api/v1/sites` 仅用于新建。实例须显式启用 Site 并处于管理模式。服务端在读取正文前验证发布凭据和空间授权，浏览器请求如带 Origin 必须与 API 同源。原 Markdown 接口和返回值保持不变。

使用 `multipart/form-data`。唯一的 `manifest` 文本字段包含以下结构的 JSON，每个路径对应一个按顺序从 `file_0` 开始编号的文件字段。文件名由清单决定。拒绝重复、缺失或额外字段。

```json
{
  "version": 1,
  "entry": "index.html",
  "files": [
    { "path": "index.html", "field": "file_0" },
    { "path": "js/main.mjs", "field": "file_1" }
  ]
}
```

- 必须包含非空的根入口 `index.html`。路径为 NFC 形式的相对路径，最长 900 个 UTF-8 字节。拒绝隐藏路径、空路径段、反斜线、百分号、查询或片段分隔符和控制字符。
- 文件字段的 Content-Type 须与扩展名匹配。HTML、CSS、JS/MJS 和 JSON 使用 UTF-8，JS 接受 `text/javascript` 或 `application/javascript`。服务端解析 JSON，检查 PNG、JPEG、WebP、GIF、AVIF 的特征字节和 WOFF/WOFF2 文件头。拒绝 SVG。
- 按最终路径分别计入入口及所有文件的实际字节。清单文本最多 2 MiB，含 multipart 封装的完整请求另限 22 MiB，无 Content-Length 时同样执行。超限返回 413 `BUNDLE_TOO_LARGE`。
- 清单和部署提交成功后返回 201，JSON 包含 `siteId`、`url`、`deploymentId` 和 `version`，首版为 1。站点地址为 `https://<site-id>.<domain>`。预览使用独立标识 `v-<preview-id>`。新建响应不返回预览标识。结果未知时重试可能创建另一个站点。

| 每次部署    | 限制     | 精确值                             |
| ----------- | -------- | ---------------------------------- |
| Site 单文件 | ≤ 10 MiB | 10,485,760 字节                    |
| Site 整包   | ≤ 20 MiB | 20,971,520 字节                    |
| Site 文件数 | ≤ 200    | 含入口，内容相同的不同路径分别计数 |

### 可选子域名

启用别名写入后，仅在新建时向 multipart 的 `manifest` JSON 添加字符串字段 `subdomain`，例如 `"subdomain": "weekly"`。省略时使用原有协议。不得在文件名、查询、路径或更新清单中指定别名。名称按 [CLI 规则](zh-CN/cli.md#自定义子域名) 校验并转为小写。格式错误返回 400，关闭写入时返回 403，名称被占用时返回 409，均不自动重试。

两个发布入口成功时，`url` 仍与 `siteId` 匹配。存在生效的别名且允许读取时，另返回 `customUrl` 作为首选分享地址。上传、回滚和停用同时作用于两个地址，版本清单和预览地址不变。

## 更新静态站点

`POST /api/v1/sites/<site-id>/deployments` 使用和新建相同的 multipart 字段与限额。每次提交完整目录或单文件。成功返回 201 和相同的 `siteId`、`url`，以及新的 `deploymentId` 和递增的 `version`。限额只计算本次快照。

- 身份和空间来自服务端凭据映射。同一空间内其他已授权凭据可继续发布，操作记录保留实际发布者。未授权身份返回 401。未启用 Site 或 Origin 不符时返回 403。
- 目标不存在、已停用、属于其他空间或环境时统一返回 404 `NOT_FOUND`。未通过授权前不读取上传内容。显式更新失败不会创建其他站点。
- 上传前读取站点修订号。更新或回滚先行生效时，落后的操作返回 409 `CONFLICT`。客户端收到冲突或超时应先核对版本，避免重复发布。

## 受保护发布

普通发布和站点更新使用版本 1。为新文档或新站点设置访问限制时，沿用对应 multipart 路径，把上传清单改为 `version: 2` 并增加 `access` 对象。R2 存储清单继续使用版本 1。例如下面的文档要求先设密，7 天后过期。

```json
{
  "version": 2,
  "entry": "report.md",
  "assets": [],
  "access": { "passwordMode": "pending", "expiresIn": "7d" }
}
```

- `passwordMode` 必填。`provided` 要求独立的 `password` 文本字段。`generate` 在成功回执中单独返回一次 `generatedPassword`。`pending` 阻断读取，等本人在后台设密。`none` 仅用于限时分享。
- `expiresIn` 接受正整数加 `m`、`h` 或 `d`。`expiresAt` 使用带时区的 RFC 3339 时间。最多提供一个。禁止把权限或密码放进 URL、版本 1 清单或站点更新请求。
- 成功响应增加 `access`，包含 `mode` 和 `expiresAt`。模式为 `link`、`pending` 或 `password`，截止时间为 UTC 字符串或 null。缺少确认或策略不符时按结果未知处理。旧服务拒绝版本 2。禁止移除保护参数重试。
- 未解锁的页面导航转入根域 `/unlock`。资源、HEAD、范围请求及条件请求未获授权时返回 404。已到期或待设密的内容统一返回 404，认证及受保护响应使用 `no-store`。

## 管理已有链接

`POST /api/v1/management` 只接受 HTTPS、无查询参数的 `application/json`，请求体最多 8 KiB，一次一个动作。接口默认关闭，需[配置本人管理权限](zh-CN/deployment.md#本人管理接口)。通过身份与来源检查后按映射空间访问单条已知记录。响应禁止缓存。远程 [MCP 管理工具](mcp.md#manage-existing-links) 使用相同的权限与存储逻辑。

每次提供 `action`、`kind`（`document` 或 `site`）和公开 `id`。子域名操作只接受站点 ID。除两个查询外，必须再传当前正整数 `revision`。拒绝未声明字段。

| 动作                                | 附加参数和语义                                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- |
| `settings`                          | 查询当前设置和可用动作                                                                            |
| `check-subdomain`                   | `subdomain`，只返回规范化前缀、`available`、`current` 和 `revision`                               |
| `set-subdomain`、`remove-subdomain` | 仅设置时传 `subdomain`，更换时一次提交                                                            |
| `password`、`generate`、`lock`      | 仅 CLI 私下设密时用 `password` 动作和同名字段。生成密码或锁定待设密不传原文。已设密不能改为待设密 |
| `remove-password`、`revoke`         | 恢复凭链接访问或只撤销读者会话                                                                    |
| `expiry`、`clear-expiry`            | 仅设置时传从本次保存起算的 `expiresIn` 或带时区的 `expiresAt`，二选一                             |

```json
{
  "action": "set-subdomain",
  "kind": "site",
  "id": "aaaaaaaaaaaaaaaaaaaa",
  "subdomain": "weekly",
  "revision": 12
}
```

成功返回 200。设置回执包含 `kind`、`id`、原始 `url`、`revision`、`state`、`expired`、`access`（`mode` 及 UTC `expiresAt` 或 null）和 `actions`。站点另含内容 `version`、`subdomain`（可为 null），绑定后附 `customUrl`。写入另含 `changed`，实际变更时修订号加一，无变化时不变。仅 `generate` 在成功响应中包含一次性 `generatedPassword`。MCP 不接受自选密码，回执剔除 `password` 动作。

参数错误返回 400，未认证或无权返回 401 或 403。目标不存在、已删除或跨空间统一为 404 `TARGET_UNAVAILABLE`。409 可为 `REVISION_CONFLICT`、`SUBDOMAIN_UNAVAILABLE` 或 `STATE_CONFLICT`。HTTP 状态与管理错误码必须匹配。例如，408 搭配 `TARGET_UNAVAILABLE` 不能证明目标不可用。客户端遇到这类矛盾、服务端错误、断线或回执不符时按 `RESULT_UNKNOWN` 处理，只读核对后再决定是否继续。旧版服务未提供此路由时不能据此判断原链接已删除。

## 一键访问链接

使用 [一键访问链接部署流程](zh-CN/deployment.md#一键访问链接) 后，本人先向 `POST /api/v1/management` 发送 `{"action":"share-link-capabilities"}`。响应中的 `mode` 为 `off`、`read` 或 `write`，`create` 列出可随新建一起签发的作品类型，`actions` 列出可用管理操作。旧版 `settings` 和发布结果查询的响应结构不变。能力不明时停止，禁止降级重发。

新建时使用[受追踪的发布入口](#发布结果查询)，REST 传 `Mote-Operation-Id` 请求头，MCP 传 `operationId`。在版本 2 的 `access` 中显式传 `shareLink: true`。只允许 `passwordMode` 为 `provided` 或 `generate`，[MCP](mcp.md#one-click-share-links) 只支持后者。链接默认跟随作品截止，可选 `shareLinkExpiresIn` 或 `shareLinkExpiresAt` 指定不晚于作品截止的独立期限。成功回执额外包含 `shareUrl` 和实际截止 `shareLinkExpiresAt`（UTC 时间或 null）。更新、回滚、草稿和未请求链接的发布均不签发。

管理操作沿用同一端点，按 `kind` 与 `id` 查询 `share-link-status`。返回 `status`（`none`、`active`、`expired`、`revoked`）、`revision`、`issuedAt`、`followsPublication`、`independentExpiresAt`、有效截止 `expiresAt` 和 `actions`。所有写入都要求已核对的 `revision`，成功后修订号加一。冲突返回 409，不能自动重试。

- `create-share-link` 要求作品已设密且没有有效链接。可用 `expiresIn` 或 `expiresAt` 指定链接期限。
- `rotate-share-link` 原子替换现有链接并撤销它授予的会话。省略新期限时沿用当前跟随方式或独立截止时刻。
- `revoke-share-link` 仅撤销链接及其授权。`revoke` 仍只撤销读者会话，保留链接和密码。

仅签发和重新生成返回完整 `shareUrl`。断线后按原操作编号确认发布结果，再查询链接状态。两项查询都不能找回凭据，当前状态也不能证明某次超时的重新生成已经提交。

## Site 草稿

草稿仅面向已有正式版的 managed Site，需启用[本人草稿权限](zh-CN/deployment.md#site-私有草稿)。`POST /api/v1/sites/<siteId>/drafts` 使用完整 Site multipart 快照。先验身份、空间和活动站点，再读正文。只接收 `version`、`entry` 和 `files` 的上传清单。拒绝查询参数、别名和创建时的保护选项。沿用 Site 上传限制，上传超限返回 413。示例为 HTTP 201 的响应，所有 ID 和域名均为虚构值。

```json
{
  "status": "draft",
  "siteId": "aaaaaaaaaaaaaaaaaaaa",
  "deploymentId": "bbbbbbbbbbbbbbbbbbbb",
  "version": 5,
  "baseVersion": 4,
  "liveVersion": 4,
  "revision": 13,
  "previewUrl": "https://admin.mote.example/#draft=cccccccccccccccccccc"
}
```

查询及变更使用 `POST /api/v1/management`，仍限 8 KiB JSON，越界或参数非法均返回 400。公共字段为 `kind: "site"`、`id`（原始站点 ID）和以下 `action`。成功均返回 HTTP 200。

| 动作            | 附加字段                                   | 响应                                                                                                                                                                                            |
| --------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list-drafts`   | 可选 `before`，不包含该版本                | `status: "drafts"`、当前地址及访问状态、`liveVersion`、`revision`、最多 20 条倒序 `items` 和 `nextBefore`。每条含基准版本、文件统计、保存时间、过时标记、可用操作、清理状态，允许时另有本人入口 |
| `promote-draft` | `deploymentId`、`version`、`revision`      | `status: "live"`、同一部署及版本、原始地址、可选别名地址、修订号、`access`、`expired`                                                                                                           |
| `discard-draft` | 上述三个字段和相同的 `confirmDeploymentId` | `status: "discarded"`、站点和部署 ID、版本、修订号及 `cleanupPending`                                                                                                                           |

目标不存在或跨空间返回 404。409 中 `REVISION_CONFLICT` 要求重新核对，`DRAFT_STALE` 表示正式版本曾切换，`STATE_CONFLICT` 表示版本、状态或文件完整性检查未通过。保存、上线和丢弃均不会自动重试。缺少回执时先[按编号查询](#发布结果查询)，未追踪的请求只读核对草稿列表与 Admin 历史。参见 [MCP 工具](mcp.md#private-site-drafts)。

## 发布结果查询

在已启用恢复的 managed 实例上，使用与发布相同的认证方式。下列请求全部为 POST，响应均为 `Cache-Control: no-store`。不接受查询参数。[部署顺序](zh-CN/deployment.md#发布结果查询)包含 Access 保护和 D1 迁移。

- `/api/v1/operations` 仅接收不超过 1024 字节的 JSON。传 `{"action":"capabilities"}` 获取 `mode`、当前身份允许追踪写入的 `actions` 和 `retentionDays`（30）。`off` 不提供查询，`read` 只提供查询，`write` 允许列表内的动作。只有确认支持后才能使用追踪入口。
- 向下表的写入口提供唯一的 `Mote-Operation-Id` 请求头，值为调用前保留的小写 UUID v4。每个动作单独编号。沿用原校验、正文和成功状态码，成功回执增加 `operationId`。无编号的原入口保持兼容，不接受此请求头。
- 对已登记的编号再次提交返回 409 `OPERATION_ID_REUSED`，即使换正文、动作、主体或目标也不会重放。超出配额返回 429 `OPERATION_LIMITED`。请求可能在登记前失败，不能凭查不到记录推断未提交。

| 动作              | 追踪入口                                        | 正文                      |
| ----------------- | ----------------------------------------------- | ------------------------- |
| `create-document` | `/api/v1/operations/publish`                    | Markdown multipart        |
| `create-site`     | `/api/v1/operations/sites`                      | 新站 multipart            |
| `deploy-site`     | `/api/v1/operations/sites/<siteId>/deployments` | 完整替换 multipart        |
| `save-draft`      | `/api/v1/operations/sites/<siteId>/drafts`      | 本人草稿 multipart        |
| `promote-draft`   | `/api/v1/operations/promote`                    | 本人上线 JSON，最多 8 KiB |

查询时向 `/api/v1/operations` 提交以下 JSON。仅用原身份和已保存编号，不需要原文件。

```json
{ "action": "status", "operationId": "e22a7830-463b-4907-84a3-688966042044" }
```

成功查询返回 200、相同的 `operationId` 和以下状态。除 `unknown` 外均含 `action`。

| `status`    | 允许返回的信息                                                                                                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `committed` | `receipt` 记录原对象、部署、版本及适用的访问摘要。单独用 `current` 返回有权查看的当前状态，如 `liveVersion`、`isCurrent`、有效别名或仍可用的草稿入口。已撤回回执只返回 `receiptAvailable: false` |
| `pending`   | 正在处理或待核实，可含 `retryAfterSeconds`                                                                                                                                                       |
| `failed`    | 已确认未提交，含 `error.code`                                                                                                                                                                    |
| `unknown`   | 编号未登记、不属于该身份和空间、已过查询期或缺少充分证据。仅含编号和状态                                                                                                                         |

可用的文档回执必须同时包含 `id` 和该实例对应的完整 `url`。Site 上线回执中的原始地址与可选别名地址也必须属于当前实例。文档缺少地址或任一地址不符时，客户端保留待核对记录。已撤回的回执以 `receiptAvailable: false` 确认提交，不包含地址。

查询从不返回 `generatedPassword`。创建时生成过密码的回执以 `generatedPasswordLost: true` 提醒调用方，原响应丢失时需本人单独重设。查询失败或状态未确认时不能自动换入口、改保护条件或重发。

[MCP](mcp.md#publication-recovery) 使用 `params.arguments.operationId`。生成与查询工具的消息上限为 8 KiB。Admin 只在本人同源 `/api/sites/drafts` 的上线 JSON 中接收编号，用同源 `/api/operations` 及上面的查询正文核对。两者都要求原有的本人会话与 CSRF 校验，后台身份和 API 身份分别判断。

## MCP 发布

`POST /api/mcp` 先鉴权，再读取 JSON-RPC。通过 `tools/list` 查询可用工具。远程始终支持 `publish_markdown`。API 在 `managed` 模式下启用 Site 且域名与 Viewer 地址一致时，另提供 `publish_html`。参数为非空 `html` 文本和可选的 `siteId`，禁止传入本地路径字段。开放别名写入时还可在 `params.arguments` 中传新建专用的 `subdomain`，与 `siteId` 互斥。省略 ID 表示新建，指定 ID 表示整站替换为单个 `index.html`。

更新目标必须放在 `params.arguments.siteId`。启用 Site 后，远程 MCP 在接收 JSON 前先读取 D1 中的站点变更序号。解析后若目标在接收期间发生更新或回滚，返回 `CONFLICT`，其他站点的变更不影响本次提交。之后继续按修订号提交。指定目标失败时不会新建站点。

按 JSON 解码后的 UTF-8 字节计算文件大小。请求体另设上限，按当前最大文本限额的 6 倍加 64 KiB 计算，容纳 Unicode 转义。超过传输上限返回 HTTP 413。未知工具或无效参数返回 JSON-RPC 错误 `-32602`。发布失败返回 `result.isError`，超限含 `BUNDLE_TOO_LARGE`。成功时 `result.content` 提供 URL，`result.structuredContent` 提供对应 REST 成功字段。

本地 stdio 另有 `publish_markdown_file`、`publish_html_file` 和 `publish_site`，使用 CLI 的文件扫描和 REST 上传。详见 [MCP 工具](mcp.md)。

## 公开访问（Viewer）

| 路由                                   | 说明                                                                                                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `GET/HEAD /{document-id}`              | 渲染后的 HTML；HEAD 仅返回响应头（HTML 白名单净化，仅可信目录与折叠定位/代码复制/图片查看/脚注预览脚本，严格 CSP） |
| `GET/HEAD /{document-id}/a/{asset-id}` | 图片资产；HEAD 仅返回响应头（Content-Type 来自 manifest）                                                          |
| `GET /robots.txt`                      | `User-agent: * Disallow: /`                                                                                        |
| `GET /health`                          | `{"status":"ok"}`（不访问 R2）                                                                                     |

- Malformed ID 与不存在的 ID 返回**完全相同的 404**，不暴露枚举信息。
- 纯 R2 模式下，文档边缘缓存 1 年，浏览器缓存 5 分钟，图片使用 `immutable` 缓存 1 年。迁移及管理模式下正文与图片使用 `no-store`，停用或删除返回 404，目录不可用时返回 503。
- 安全头：`Content-Security-Policy`（`script-src` 仅授权固定导航（含目录、折叠定位和标签切换）、代码复制、图片查看及脚注预览脚本的 SHA-256 哈希）、`Referrer-Policy: no-referrer`、`X-Robots-Tag: noindex` 等，详见 [security.md](security.md)。

## ID 格式

| 类型        | 格式           | 熵       | 生成                     |
| ----------- | -------------- | -------- | ------------------------ |
| Document ID | 16 字符 Base58 | ≈ 94 bit | `crypto.getRandomValues` |
| Asset ID    | 12 字符 Base58 | ≈ 70 bit | 同上                     |

Base58 字符表排除 `0 O I l`。校验正则见 `@mote/core` 的 `isDocumentId` / `isAssetId`。

## 文档版本管理

原来的 `POST /api/v1/publish` 始终新建。版本接口仅供托管实例的本人管理身份使用，先认证，再检查目标和权限。旧版操作能力列表保持原有五种动作。新增请求与回执见[共享协议](../packages/protocol/src/document-versions.ts)。

| POST 路径                            | 请求                                                                           | 结果                               |
| ------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------- |
| `/api/v1/document-versions`          | JSON，最多 1024 字节。`action` 取 `capabilities`、`list` 或 `status`           | 能力和可写动作、文档历史或操作结果 |
| `/api/v1/document-versions/update`   | `multipart/form-data`，与普通文档相同的版本 1 上传清单、完整正文和所有托管图片 | 提交完整新版本                     |
| `/api/v1/document-versions/rollback` | JSON，仅含正整数 `version`                                                     | 切换到已提交且仍存在的非当前版     |

`list` 需传 `documentId`，可用 `before` 获取更早的版本。返回 `id`、`currentVersion`、`revision`、`state`、访问摘要、`actions`、`items` 和 `nextBefore`。`status` 需传原 `operationId`，按原身份核对。`read` 模式可查不可写。

两个写入路径都要求 `Mote-Document-Id`、`Mote-If-Revision` 和 `Mote-Operation-Id` 请求头，分别为原始文档 ID、已确认的正整数修订号、客户端预先保存的全新小写 UUID v4。禁止在 URL 或日志中记录这些值。写入期间不得改变访问策略。提交时再次核对状态、修订号、当前版本与操作租约，冲突返回 409。成功返回 HTTP 200 和 `id`、`url`、`version`、`previousVersion`、`revision`、`access`、`operationId`。

`update-document` 与 `rollback-document` 需要[发布结果查询](#发布结果查询)，沿用 30 天查询期。`receipt.version` 描述该操作的结果，`current.liveVersion` 提示核对时的当前版。删除文档或对应版本后，成功操作可能仅返回 `receiptAvailable: false`。查不到回执不能推断为可重发。
