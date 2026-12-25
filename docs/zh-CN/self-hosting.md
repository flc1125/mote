# 自托管 Mote

[English](../self-hosting.md)

默认的 Markdown 部署使用 Cloudflare 上的两个 Worker 和一个私有 R2 存储桶，无需数据库。发布 Site 和启用个人后台另需 D1 目录。
本指南说明如何部署自己的 `https://<your-domain>` 实例。
小规模负载可能在免费额度内运行，详见下方[成本](#成本)与渲染容量说明。

## 选择部署流程

| 目标                                             | 操作流程                                                                   |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| 新建 token 模式实例                              | 按下方步骤 1–8 操作。                                                      |
| 新建 Access 实例，使用浏览器登录或 Service Token | 按步骤 1–3 和 6 配置资源与 DNS，然后完成 [Access 部署流程](#access-部署)。 |
| 将已有 token 实例迁移到 Access                   | 按顺序执行[迁移与回退流程](migrations.md#将已有实例迁移到-access)。        |

新建 Access 实例无需先部署 token 模式。
步骤 1 的鉴权变量使用 [Access 配置](#access-部署)，不要使用 token 配置。
跳过 token 专用的步骤 4、7 和 8。
客户端配置见[鉴权指南](authentication.md)。安装 npm 包不会部署 Worker，仓库工作流见[部署自动化](#部署自动化)。

> 下文命令中的 `<your-domain>` 是占位符——替换成你自己的（子）域名，如 `mote.example.com`。

## 前置条件

- 一个 [Cloudflare 账号](https://dash.cloudflare.com/sign-up)，且域名已作为 **zone** 托管在 Cloudflare（NS 指向 Cloudflare）
- Node.js 26 和根目录 [package.json](../../package.json) 的 `packageManager` 字段指定的 pnpm 版本
- 克隆本仓库并安装依赖：

```bash
git clone https://github.com/flc1125/mote.git
cd mote
pnpm install --frozen-lockfile
```

下文通过 `--env=""` 显式使用**顶层配置**；仓库的 `access-test` 是本项目独立测试部署的环境。

## 1. 配置部署目标

在创建资源或设置 secret 前，先选择自己的 Worker 名称、域名和 R2 bucket。示例在你的 Cloudflare 账号中使用 `mote-api`、`mote-viewer` 和 `mote-documents`；名称已被使用时，选择新名称并在后续步骤中一致替换。

以下步骤适用于新建的纯 R2 实例。请在 API 和 Viewer 两份 Wrangler 配置中移除顶层的 `[[d1_databases]]` 表，并将 `MOTE_STORAGE_MODE` 改为 `"r2"`。已使用托管模式的实例应保留 D1 绑定并关闭 Viewer 执行前缓存。

在 `apps/viewer/wrangler.toml` 中修改顶层配置和 R2 绑定，启用执行前缓存。

```toml
name = "mote-viewer"
routes = [{ pattern = "<your-domain>/*", zone_name = "<your-zone>" }]

[vars]
MOTE_STORAGE_MODE = "r2"

[cache]
enabled = true

[[r2_buckets]]
binding = "DOCUMENTS"
bucket_name = "mote-documents"
```

编辑 `apps/api/wrangler.toml` 的顶层字段和 R2 绑定。新建纯 R2 实例时，按所选鉴权模式的示例替换生产 `[vars]` 配置块。在配置[托管发布](#可选的托管发布)前，省略站点域名、别名、管理、访问权限写入、草稿和恢复相关设置。
**token 模式**使用下方 `[vars]`，并移除本项目 Access 部署使用的 `MOTE_ACCESS_ISSUER`、`MOTE_ACCESS_AUD` 和 `MOTE_ACCESS_HOSTNAME`。
**Access 模式**不要使用这些 token 设置，改用自己的 [Access 配置](#access-部署)。

```toml
name = "mote-api"
routes = [{ pattern = "<your-domain>/api/*", zone_name = "<your-zone>" }]

[vars]
MOTE_STORAGE_MODE = "r2"
VIEWER_BASE_URL = "https://<your-domain>"
MOTE_AUTH_MODE = "token"

[[r2_buckets]]
binding = "DOCUMENTS"
bucket_name = "mote-documents"
```

这些片段用于替换现有值，不是完整配置文件，也不能直接作为额外 TOML 表追加。保留各文件的 `main` 和兼容日期；两个 Worker 必须绑定同一 bucket。

`<your-zone>` 为 DNS zone 名，如 `example.com`。API 占有 `/api/*`，其余路径由 Viewer 处理。两个 Worker 均使用 Routes 与代理 DNS，最具体路由优先；同一主机名下 Routes 优先于 Custom Domains。

在 fork 中使用 `pnpm build` 或启用 CI 前，先适配 [fork 构建检查](#fork-构建检查)。
步骤 5 的应用级 Wrangler dry-run 可独立检查打包结果，不依赖项目目标白名单。

仅 token 模式的 staging 可移除路由并启用 `workers_dev = true`，同时将 API 的 `VIEWER_BASE_URL` 指向 Viewer 域名。Access 模式需使用受保护域名并关闭 workers.dev 和 preview URLs。

## 2. 登录 Cloudflare

```bash
pnpm --filter @mote/api exec wrangler login
```

会打开浏览器完成 Wrangler 授权。选择包含目标 DNS zone 和 Worker 资源的账号；需要区分多个账号时，在两个 Worker 顶层配置中明确 `account_id`。

## 3. 创建 R2 bucket

```bash
pnpm --filter @mote/api exec wrangler r2 bucket create mote-documents
```

## 4. 生成并保存发布 token

```bash
openssl rand -hex 32
```

把输出妥善保存——它就是 CLI/MCP 使用的 `MOTE_TOKEN`。然后设置为 API Worker 的 secret（提示时粘贴）：

```bash
pnpm --filter @mote/api exec wrangler secret put MOTE_TOKEN --env=""
```

secret 命令使用前面选择的 API Worker 名称与账号。若 Wrangler 提示创建 Worker，核对目标名称。轮换时设置替代值并同步使用它的客户端；值不进入 Git 或共享日志。

## 5. 部署

先检查配置后的两个 Worker 能够成功打包。以下命令不上传 Worker，也不验证线上 DNS 或 Access 设置：

```bash
pnpm --filter @mote/api exec wrangler deploy --dry-run --env=""
pnpm --filter @mote/viewer exec wrangler deploy --dry-run --env=""
```

再部署选定的顶层配置：

```bash
pnpm --filter @mote/api exec wrangler deploy --env=""
pnpm --filter @mote/viewer exec wrangler deploy --env=""
```

## 6. 添加 DNS 记录

Worker 路由要求主机名有一条代理的 DNS 记录。Cloudflare Dashboard → 你的 zone → **DNS → Records → Add record**：

- Type：`AAAA`
- Name：你的子域（如 `mote`）
- IPv6 address：`100::`
- Proxy status：**Proxied**（橙色云）

（该记录是占位——请求会被 Worker 路由直接接管。）

## 7. 验证

```bash
curl https://<your-domain>/health          # viewer: {"status":"ok"}
curl https://<your-domain>/api/health      # API:    {"status":"ok"}
```

从仓库根目录使用步骤 4 保存的 token，发布一篇内容虚构的小型测试文档：

```bash
export MOTE_TOKEN="<你的 token>"
export MOTE_API_URL="https://<your-domain>"
export MOTE_AUTH_MODE="token"
pnpm --filter @mote/cli build
node apps/cli/dist/cli.js docs/examples/weekly-report.md
```

打开返回的 URL，确认报告及远程图片正常显示。验证本地图片上传时，发布 `docs/examples/markdown-compatibility.md`，检查两个 logo 引用是否对应同一已上传资产。每次发布 Markdown 都会创建新文档。

用 `curl -I <published-url>` 检查文档响应头：浏览器 `Cache-Control` 应包含 `max-age=300`，Cloudflare CDN 策略应包含 `max-age=31536000`。重复请求命中同一边缘节点时可能看到 `cf-cache-status: HIT`，Worker 新版本的首次缓存未命中属于预期。dry-run 本身不能证明部署后的缓存行为。

## 8. 配置客户端

CLI（`~/.config/mote/config.json`）：

```json
{
  "apiUrl": "https://<your-domain>",
  "authMode": "token",
  "token": "<你的 token>"
}
```

远程 MCP（`publish_markdown` 工具）：

```text
URL:   https://<your-domain>/api/mcp
Header: Authorization: Bearer <你的 token>
```

## 可选的托管发布

上述流程保留纯 R2 的 Markdown 部署。仓库里的 Site 和 Admin Wrangler 文件**仅供本地模拟**，没有远程路由。按[上线步骤](deployment.md#托管模式上线检查)从评审过的目标配置生成单独的部署文件。

1. 按[目录迁移](migrations.md#可选的目录迁移)操作。各环境使用独立的私有 R2 桶和 D1 库，同一环境的 Worker 绑定相同的 `DOCUMENTS` 和 `CATALOG`。私下为 API 配置 `MOTE_PUBLISHERS`，把已验证的身份映射到空间和不同操作人。静态 token 实例使用 `token` 键。
2. 对账后将 API 与 Viewer 都切到 `MOTE_STORAGE_MODE=managed`。Site Worker 同样使用该模式。在 API 与 Site 上将 `MOTE_SITE_DOMAIN` 设为不带协议的根主机名，API 的 `VIEWER_BASE_URL` 设为对应的 HTTPS 源地址。泛域名和凭据隔离验证通过后再启用 Site，检查远程 MCP 的工具列表是否包含 `publish_html`。
3. Admin 需要独立的 Access 应用及 AUD，校验 issuer 和精确主机，指定本人 `MOTE_ADMIN_SUBJECT`、对应的 `MOTE_SPACE_ID` 和至少 32 字节的私有随机密钥 `MOTE_CSRF_SECRET`。`migrating` 模式下后台只读。将 `MOTE_SITE_DOMAIN` 设为与 API 一致的根域，`MOTE_ACCESS_HOSTNAME` 设为 `admin.` 加该根域。后台据此校验同源请求并生成公开链接。Cookie 仅发送给目标主机。参见[上线检查](deployment.md#托管模式上线检查)。
4. 如需启用[自定义子域名](deployment.md#自定义子域名)、[密码与有效期](deployment.md#访问权限上线)、[本人管理](deployment.md#本人管理接口)、[私有草稿](deployment.md#site-私有草稿)或[发布结果查询](deployment.md#发布结果查询)，按[功能迁移顺序](migrations.md#功能迁移)准备数据库，再逐项执行上线检查。

## 成本

小规模负载可能在免费额度内运行。按账号当前的 Worker 请求/CPU 限额和 R2 存储/操作额度规划容量；域名注册及超出免费额度的用量可能产生费用。仅纯 R2 模式可以在 Viewer 执行前返回缓存。使用 `migrating` 或 `managed` 时，读取文档或图片前还要计入 Viewer 执行和 D1 查询。不可变发布会持续增加存储的文档包，远程图片可用性由外部站点决定。

公式和图表布局有[渲染预算](markdown.md#渲染预算)，但这不保证每篇支持的文档都满足免费计划的 CPU 限额。选择容量时应检查代表性文档的缓存未命中请求。

<a id="access-部署尚未发布"></a>

## Access 部署

使用独立测试域名、Worker 与 R2。仓库的 `access-test` 绑定属于本项目，不得原样部署到别人的账号或复制其 AUD 到生产。

测试 API 和 Viewer 使用 `test.mote.pub`，后台使用 `admin.test.mote.pub` 和独立的 Access 应用。三个 Worker 共用私有桶 `mote-test-documents` 和数据库 `mote-test-catalog`。`apps/auth-probe` 使用虚拟账户/身份配置且无路由，仅用于本地回归测试和 dry-run 构建，不得指向真实云端资源。

在 `<your-domain>` 上，按下表将相应路径纳入同一个发布端 Access 应用。逐项验证精确路径和子路径。Admin 使用独立主机和 Access 应用。

| 何时需要                         | API 路径                                     | 用途                                                       |
| -------------------------------- | -------------------------------------------- | ---------------------------------------------------------- |
| 基础发布与登录                   | `/api/mcp`、`/api/auth/*`、`/api/v1/publish` | 远程工具、身份查询和 Markdown 上传                         |
| 使用支持恢复的 CLI 或本地 MCP 前 | `/api/v1/operations`                         | 上传前查询能力，恢复关闭时也需要。开启后还用于查询操作结果 |
| 启用 Site 发布                   | `/api/v1/sites` 和 `/api/v1/sites/*`         | 新建、更新和已启用的草稿上传                               |
| 启用本人管理或私有草稿           | `/api/v1/management`                         | 管理设置及草稿操作                                         |
| 启用追踪写入                     | `/api/v1/operations/*`                       | 开放追踪写入前核实子路径覆盖                               |

升级客户端前，用实际发布身份向 `POST /api/v1/operations` 发送 `{"action":"capabilities"}`。恢复关闭时应返回 HTTP 200、`mode: "off"` 和 `actions: []`。普通发布可省略操作编号继续上传。收到 `401` 或 `403` 时客户端会停止上传，先检查 API 路径、登录状态和发布者映射。匿名请求不应取得能力数据。仅验证 MCP 登录无法覆盖这条路径。

1. 配置 Zero Trust 登录源及明确的发布者 Allow 策略。按上表核实保护范围。健康检查和必要的 OAuth 发现元数据保持公开，文档及图片由 Viewer 检查读者权限。
2. 启用 Managed OAuth 与实际客户端需要的 localhost/loopback 回调，不添加任意公网回调通配。核对完整 `/api/mcp` resource 和 issuer。Codex 沿用预注册 public client 与精确回调，见 [MCP 指南（英文）](../mcp.md#codex)。
3. 按实例风险选择 token 和授权会话时长，在 `oauth_configuration` 下设置 `grant.access_token_lifetime` 和 `grant.session_duration`。这些设置与应用普通会话时长不同。通过 API 更新时：
   - GET 当前应用配置。
   - 保留其他字段，将预期变更加入完整配置后 PUT。不能只 PUT 局部片段。
   - 再次独立 GET 应用配置，比对精确时长。
   - 参考 [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)。
4. 机器发布另加 Service Auth 策略，仅选指定令牌且只关联目标应用；不要允许任意服务令牌。创建、轮换、禁用及环境配置见[机器发布](authentication.md#机器发布)。
5. 保留 API Worker 的路由与绑定，在相应部署配置中替换鉴权变量（不是直接追加第二个 `[vars]`）：

```toml
workers_dev = false
preview_urls = false

[vars]
MOTE_STORAGE_MODE = "r2"
VIEWER_BASE_URL = "https://mote.example.com"
MOTE_AUTH_MODE = "cloudflare-access"
MOTE_ACCESS_ISSUER = "https://your-team.cloudflareaccess.com"
MOTE_ACCESS_AUD = "<your-application-aud>"
MOTE_ACCESS_HOSTNAME = "mote.example.com"
```

`MOTE_ACCESS_HOSTNAME` 是受保护的 API 主机，不是另一个 Viewer 主机。Access 签发 opaque token，Worker 校验 Access 注入的签名断言，不把客户端 token 当 JWT。错误签名、issuer/AUD/时间/身份/主机均拒绝；不信任邮箱头、Cookie、Client ID 或管理 API token。

6. 部署前核对环境、Worker 名称、路由优先级和 bucket。
   使用顶层配置时，先完成 Access 配置，再执行[步骤 5](#5-部署)中的命令。
   使用命名测试环境时，明确选择该环境，不执行生产命令。
   修改已有生产部署前，需要独立授权。
7. 按[CLI 登录/状态/发布/退出](authentication.md#用户登录cli-与本地-stdio)及 [Codex 指南（英文）](../mcp.md#codex)逐项验证：
   - 匿名发布被拒绝。
   - 发现元数据中的 resource 等于完整 `/api/mcp` URL。
   - 获准用户和已配置的 Service Token 可以发布。
   - 无效凭据被拒绝。
   - 默认凭链接分享的样本文档和图片无需发布者登录。对受保护样本，核实图片也受同一读者限制。
   - 备用 Worker 主机不能发布。
   - 记录版本和结果，不记录凭据值。

已有 token 实例请按[迁移与回退步骤](migrations.md#将已有实例迁移到-access)操作，不留无鉴权窗口。凭据存储、兼容性与会话限制见[鉴权指南](authentication.md)。OAuth 登录授权不等于生产部署或配置变更授权。

## fork 构建检查

`pnpm build` 会精确核对本项目的生产与测试配置。在 fork 中使用此命令或启用 CI 前：

1. 在 `scripts/workers/targets.json` 中填写自己的资源名称、域名、zone 与账号。
2. 在 `scripts/workers/config.mjs` 中适配鉴权变量及环境。

当前 API 预期配置固定为 Access。只改 Wrangler 域名或切换 token 模式会导致检查失败。
步骤 5 的应用级 Wrangler dry-run 可以独立检查打包结果，不依赖这些项目白名单。

## 部署自动化

生产 `mote-api`、`mote-viewer` 在每次推送 `main` 时，由 Cloudflare Workers Builds 分别部署。GitHub Actions 在 PR 和 `main` 上执行 CI；稳定 `vX.Y.Z` 标签仅发布 CLI 包与 GitHub Release。仓库没有 GitHub 手动 Worker 部署工作流。

资源、路由和鉴权审核完成后，再将两个生产 Worker 分别连接到自己的仓库。按[Workers Builds 预期设置](deployment.md#workers-builds-预期设置)使用 workspace 根目录 `/`、空 build command 和对应应用的 filtered Wrangler deploy command。构建凭据与构建变量配置在 Cloudflare，运行时 Secret 独立管理。步骤 5 的命令仍可用于首次自托管和明确获准的人工操作。

启用 CI 前先适配 [fork 构建检查](#fork-构建检查)。
CLI Release 代码还将仓库名和包名固定为 `flc1125/mote` 和 `mote-cli`。
在 fork 中启用包发布前，审核 `scripts/release/` 与 npm Trusted Publishing。

API 和 Viewer 最终必须对应同一个预期源码 SHA。使用[托管模式](deployment.md#逐个准备-worker)时，单独核实 Admin 和 Site。各 Worker 独立上线期间保持向后兼容。验收、故障、重试和回退见[部署操作手册](deployment.md)。Workers Builds 不代建 DNS、R2 或 Access 策略；本生产方案也不自动部署独立的 `access-test` 环境。

## 下一步

- [部署操作手册](deployment.md)——失败处理、重跑与人工恢复
- [CLI 参考](cli.md)——参数、配置、脚本化
- [MCP 指南（英文）](../mcp.md)——远程与 stdio 集成
- [架构](../architecture.md)——整体设计
