# 部署操作手册

[English](../deployment.md)

本手册面向已接入 Cloudflare Workers Builds 的 Worker 维护者。新实例先完成[自托管配置](self-hosting.md)。

## 部署与发布触发方式

| 事件               | 结果                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------- |
| Pull request       | GitHub Actions 执行 CI。目标为 `main` 时，`check` 在检出代码前拒绝来自 `develop` 的 PR |
| 推送 `main`        | 自动部署生产环境的 API、Viewer、Admin 和 Site                                          |
| 推送 `develop`     | 自动部署 `access-test` 的四个 Worker                                                   |
| 稳定 `vX.Y.Z` 标签 | 验证并发布 CLI 包和 GitHub Release                                                     |

从最新 `main` 创建独立开发分支。需要集成测试时，把该分支的改动合入 `develop`。向 `main` 提交 PR 时仍用原开发分支。**禁止将 `develop` 合并到 `main`**，包括压缩合并、变基和借其他分支整体带回。若修复仅存在于测试分支，将核实过的单独提交移植到基于 `main` 的新分支。允许从 `main` 向 `develop` 同步。

常规分支部署无需另行确认。两个分支的推送都会独立触发 CI 与 Cloudflare Workers Builds。部署可能先于 CI 完成，合并前检查 PR 结果。在 GitHub 为 `main` 要求 GitHub Actions 的 `check`，测试分支的检查名为 `check-develop`。部署不执行 D1 迁移。需要先后顺序的升级应拆分成兼容步骤。

## Workers Builds 预期设置

每个 Worker 在 Cloudflare 的**设置 → 构建**中单独连接仓库，只包括下表指定的分支。构建目录为 `/`，构建命令留空，开启构建缓存，监听 `*` 且无排除项，关闭其他分支的预览构建。仅修改文档也会触发部署。Site 重新部署会使此前签发的私有预览票据和会话失效，可从后台重新打开草稿。

| 分支      | Worker             | 部署命令                                                                                                                                                 |
| --------- | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main`    | `mote-api`         | `pnpm --filter @mote/api exec wrangler deploy --env=""`                                                                                                  |
| `main`    | `mote-viewer`      | `pnpm --filter @mote/viewer exec wrangler deploy --env=""`                                                                                               |
| `main`    | `mote-admin`       | `node scripts/workers/prepare.mjs admin production && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-production.json --env=""`   |
| `main`    | `mote-site`        | `node scripts/workers/prepare.mjs site production && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-production.json --env=""`     |
| `develop` | `mote-test-api`    | `pnpm --filter @mote/api exec wrangler deploy --env access-test`                                                                                         |
| `develop` | `mote-test-viewer` | `pnpm --filter @mote/viewer exec wrangler deploy --env access-test`                                                                                      |
| `develop` | `mote-test-admin`  | `node scripts/workers/prepare.mjs admin access-test && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-access-test.json --env=""` |
| `develop` | `mote-test-site`   | `node scripts/workers/prepare.mjs site access-test && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-access-test.json --env=""`   |

在 Cloudflare 配置构建凭据和构建变量。使用 `NODE_VERSION=24`，按根目录 [package.json](../../package.json) 的 `packageManager` 固定 `PNPM_VERSION`。升级时检查八个触发器并核实日志实际使用的版本，Corepack 可能优先采用项目版本。构建凭据与 Worker 运行时密钥分开管理。请勿把 Access 身份或发布凭据用于构建。参阅 [Cloudflare 构建配置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)。

生产 API 和 Viewer 使用顶层配置，测试使用 `--env access-test`。Admin 与 Site 的配置每次按环境生成，始终使用生成文件的顶层配置。测试 TLS 绑定和本地探针独立于这八条连接。

## 验收部署

1. 记录目标分支、完整提交 SHA 和 GitHub CI 结果。
2. 分别核实目标环境四个 Worker 的 Build ID、分支、来源 SHA、构建结果和版本 ID。逐一与当前承接流量的版本及流量比例核对。
3. 检查 `/health`、`/api/health`，再读取既有文档和图片，核对成功响应、缓存行为、安全响应头和未改变的图片字节。
4. 鉴权或发布相关变更还须验证匿名发布被拒绝、OAuth 发现和[登录后的能力查询](self-hosting.md#access-部署)。用户或机器身份的真实写入只使用明确获准的非敏感样本。Markdown 上传会创建新文档，Site 更新会替换原地址的正式版本。纯文档变更可复用只读样本和已有鉴权基线。

四个 Worker 独立部署，短暂混合版本窗口属于预期情况；单个 Build 成功不能代表整组验收通过。跨 API/CLI/Viewer 的变更采用两阶段兼容：先同时支持新旧行为，待两个 Worker 与受支持客户端均迁移后再移除旧行为。服务端上线可能早于对应 CLI 版本发布。

## 托管模式上线检查

生产 API 和 Viewer 已切换到 `managed`，共用 D1 数据库 `mote-catalog` 和私有 R2 桶 `mote-documents`。历史 Markdown 的 URL 和 R2 路径保持不变。Viewer 已关闭执行前缓存，每次读取文档和附件前都会查询索引。API 通过 `MOTE_PUBLISHERS` 密钥映射本人身份。

[生产后台](https://admin.mote.pub/) 已开启管理写入（`adminMode: "managed"`）。独立的 Cloudflare Access 应用仅允许本人登录。登录后可以编辑管理名称和备注、收藏、归档、停用、恢复或永久删除 Markdown 文档。还可以查看 Site 版本、打开预览、回滚和管理访问状态。

生产 Site 通过 `*.mote.pub/*` 提供固定地址和版本预览。保留后台及测试环境的精确路由。CLI 和 MCP 通过 API 发布，生产 API 的 `MOTE_SITE_DOMAIN` 设为 `mote.pub`。

每个环境的[发布端 Access 应用](self-hosting.md#access-部署)保护各自 API 主机上的 `/api/mcp`、`/api/auth/*` 和 `/api/v1/*`。将单列的 v1 路径合并为通配符时，先保存原目标列表，在现有应用中修改并保留 AUD、授权策略和 Managed OAuth 配置。先验证 `test.mote.pub`，通过后再改 `mote.pub`。逐环境读回目标，检查多层 v1 路径、新纳入的路径、CLI 鉴权、MCP 发现及公开的 `/api/health`。若验收失败，在受影响的环境还原原目标列表。

手动部署单个 Worker 时只会更新该服务。首次配置和人工恢复见[逐个准备 Worker](#逐个准备-worker)。

`access-test` 的 API、Viewer、Admin 和 Site 已切换到 `managed`，共用 `mote-test-catalog` 和 `mote-test-documents`。测试和生产环境均已开启 Site 发布、本人管理、私有草稿和发布结果恢复。每个环境的 API 每 5 分钟对账一次。

请保留 `mote-test-tls` 的预览专用域名绑定和 `tls-anchor` Preview，以维持泛域名 HTTPS。除 Admin 的精确路由外，`*.test.mote.pub` 请求由测试 Site 处理。

Admin 和 Site 保留本地开发配置。在仓库根目录执行 `pnpm --filter @mote/site --filter @mote/admin build`，分别验证本地、测试和生产配置。日志标有 `(simulation)` 时，对应 Worker 尚未启用，构建使用临时绑定。此时准备命令会拒绝生成部署文件。

| 环境          | Admin Worker 和路由                         | Site Worker 和路由                     |
| ------------- | ------------------------------------------- | -------------------------------------- |
| `access-test` | `mote-test-admin` · `admin.test.mote.pub/*` | `mote-test-site` · `*.test.mote.pub/*` |
| `production`  | `mote-admin` · `admin.mote.pub/*`           | `mote-site` · `*.mote.pub/*`           |

测试环境的 Markdown 和 API 使用 `https://test.mote.pub`，远程 MCP 使用 `https://test.mote.pub/api/mcp`，后台使用 `https://admin.test.mote.pub`。旧客户端需更新地址并重新登录。发布端和后台分别使用独立的 Access 应用，后台同时保留精确路由和用于签发证书的自定义域名。

首次部署时先在 `access-test` 完整演练，生产上线另行评审。各 Worker 独立构建，完成顺序不固定，每一步都要核实线上版本再继续。

1. 核对现有别名、[DNS 代理和路由优先级](https://developers.cloudflare.com/workers/configuration/routing/routes/)。验证后台、站点和预览的 TLS。如果 `mote.pub` 采用完整 DNS 接入，`admin.test.mote.pub` 和 `*.test.mote.pub` 的层级超出 [Universal SSL 的覆盖范围](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)。测试后台使用精确的 [Worker 自定义域名](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)。启用 Site 前要单独核实泛域名证书。为后台精确主机配置独立的 Access 应用，只允许本人登录，排除服务身份。实测 API 和后台的 Cookie 仅发送给各自的主机。
2. 每个环境使用独立 D1，按顺序应用 0001 至 0004。一并核对 [targets.json](../../scripts/workers/targets.json) 中对应环境的 `storage.databaseName`、`storage.databaseId`、`storage.spaceId` 以及 API 和 Viewer 的 Wrangler 绑定。遵循[迁移顺序](migrations.md#可选的目录迁移)，先把 Viewer 切到 `migrating`，关闭执行前缓存并验证旧链接。再为 API 私下配置本人及自动化工具的 `MOTE_PUBLISHERS` 映射，切到 `migrating`。
3. 在 `publishingWorkers` 对应环境填入独立的 `adminAud`，设置 `adminMode: "migrating"`。为后台单独配置并核实运行时密钥 `MOTE_ADMIN_SUBJECT` 和至少 32 字节的随机 `MOTE_CSRF_SECRET`。部署只读后台，确认精确路由及本人登录。Viewer 仍处于迁移模式时[先盘点，另行批准后导入历史文档](../../scripts/migrations/README.md#cutover-order)。停用全部旧写入端，用新检查点复跑，要求完整结束、无异常、`valid = matched = unique` 且 `inserted = 0`。
4. 对账后将 API 与 Viewer 切到 `managed`。验证缓存撤回后将 `adminMode` 切到 `managed`。确认后台精确路由已生效，再设 `siteEnabled: true` 并部署 Site。确认泛域名、未知主机拒绝访问、Cookie 隔离及两条 Site 发布路径的 Access 保护后，最后启用 `storage.sites: true` 并同步 API 的 `MOTE_SITE_DOMAIN`。用获准的样本验证 CLI 和 MCP 发布、更新后地址不变、历史预览及回滚。

### 暂停写入

先确定要暂停的入口。保留托管读取、访问检查、别名解析和删除记录。每一步都要核实已停用、已到期及受密码保护的链接仍按原策略限制访问。

| 范围                   | 处理方式                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Admin                  | 在维护期间限制后台访问，或使用兼容的只读 Admin 部署。此操作只影响网页后台。开启 Site 服务或访问权限写入时，配置生成器要求 `adminMode: "managed"`。 |
| CLI 和 MCP 管理        | 将 `storage.management` 和 API 的 `MOTE_MANAGEMENT_MODE` 改为 `read`。普通发布仍可用。用本人身份核实[管理接口](#本人管理接口)。                    |
| 草稿变更               | 将 `storage.drafts` 和 API 的 `MOTE_SITE_DRAFTS` 改为 `read`，部署包括 Admin 在内的兼容写入端。预览撤销和清理见[草稿回退步骤](#site-私有草稿)。    |
| 追踪写入               | 将 `storage.recovery` 和 API 的 `MOTE_PUBLICATION_RECOVERY` 切回 `read`。保留结果查询及[定时对账](#发布结果查询)。                                 |
| 新的分享限制和别名变更 | 按[访问权限上线](#访问权限上线)和[自定义子域名](#自定义子域名)分别暂停 API 与 Admin 的相应写入。读取端继续执行既有设置。                           |

如需全面暂停发布，还要通过评审过的维护措施暂停 REST 和远程 MCP 的普通上传，覆盖仍能发起未追踪写入的客户端。使用获准样本逐项验证。保留 Site Worker 和通配路由，确保已有链接可用。别名和草稿都依赖 `storage.sites`，单独移除该设置可能导致配置校验失败。

### 逐个准备 Worker

从仓库根目录生成指定配置并做本地验证。到 Site 步骤时将两处 `admin` 都换成 `site`。每份生成文件只含一个环境，配置位于顶层，Wrangler 的环境参数保持显式空值。实际部署另行批准后才可移除 `--dry-run`。

```sh
node scripts/workers/prepare.mjs admin access-test && \
  pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-access-test.json --env="" --dry-run
```

首次安装或获准手动恢复时使用下列生产命令。常规分支部署由上方的独立构建连接执行，无需重复运行。

```sh
node scripts/workers/prepare.mjs admin production && pnpm --filter @mote/admin exec wrangler deploy --config .wrangler/mote-production.json --env=""
node scripts/workers/prepare.mjs site production && pnpm --filter @mote/site exec wrangler deploy --config .wrangler/mote-production.json --env=""
```

生成器只检查仓库配置。DNS、TLS、Access、密钥和实际绑定须在 Cloudflare 核对。分别记录四个 Worker 的源码修订、构建 ID、部署版本和流量比例。关闭开关会阻止再次生成配置，已上线的路由需要在 Cloudflare 单独撤下。

- 启用撤回前关闭执行前缓存，清理旧边缘缓存。从多个位置预热并复测正文、图片、站点和预览。停用后 GET、HEAD、Range 及条件请求都应返回 404，恢复后应能正常读取。浏览器已下载的副本仍可能存在。
- 单站故障可在后台切换当前版本指针。开放撤回后，Worker 只能回退到仍检查目录状态的版本，无法保证时先阻断对应路由。数据库恢复后先核对删除和停用记录，再恢复流量。

### 自定义子域名

生产和 `access-test` 环境分别在 `mote.pub` 和 `test.mote.pub` 下开启自定义子域名。自托管实例需显式启用别名。已经启用通配 DNS、HTTPS 与 Site 路由的实例无需为每个名称配置路由。上线前复核通配覆盖、精确服务路由、保留名和登录 Cookie 范围。

1. 备份 D1，迁移到 `0005_site_aliases.sql`。无需回填站点或重写 R2。先升级所有读取、写入和清理逻辑。
2. 环境清单 `scripts/workers/targets.json` 中的 `storage` 需启用 `sites: true`。先设 `aliases: "read"`，可用 `reservedSubdomains` 小写名称数组追加系统保留名。在对应环境 API 的 Wrangler 变量中同步 `MOTE_SITE_ALIASES`，非空保留名列表用逗号连接写入 `MOTE_RESERVED_SUBDOMAINS`。Site 和 Admin 的生成配置会使用同一份清单。先部署 Site，再部署 Admin 和 API。
3. 验证旧地址、预览、本人登录后，将三个 Worker 的模式切到 `write`。用获准样本核对申请、更名、回滚及两个地址的撤回，验证未知名称和旧名返回 404。
4. 暂停新绑定时退回 `read`。紧急关闭别名读取时，移除清单及对应 API 的别名模式和保留名变量。保留数据库迁移和新版清理逻辑，原始主机继续可用。

## 访问权限上线

生产和 `access-test` 配置均在 API 和 Admin 开启密码与有效期写入。关闭写入后，读取检查仍然生效。各环境分别评审。

1. 备份 D1，在隔离环境演练还原。按顺序在 0005 后应用 `packages/storage/migrations/0006_publication_access.sql`。核对记录数、状态、别名和线上版本。历史记录默认凭链接、长期有效，无需重写 R2。
2. 先升级 Viewer、Site、Admin 和 API。保持执行前缓存关闭，使用 HTTPS。核对根域 `/unlock`、站点 `POST /_mote/reader` 的路由，保留共享存储模块调用 scrypt 所需的 `nodejs_compat`。在目标 Workers 套餐验证密码校验的 CPU 用量和并发预算。如果运行时拒绝旧版 PBKDF2 的 22 万次迭代，由本人在后台重设受影响的密码。
3. 读取和清理路径全部升级、托管模式和本人后台就绪后，单独评审开启写入。在 `scripts/workers/targets.json` 对应环境设置 `storage.accessWrites` 为 `true`，API 的对应 Wrangler 变量同步增加 `MOTE_ACCESS_WRITES = "enabled"`。生成的 Admin 配置沿用该开关。
4. 使用获准的非敏感样本验证文档图片、深层链接、别名、预览主机、凭据隔离、同址更新、回滚、停用、到期和续期。验证旧客户端和已预热链接，确认日志和监控不含密码及会话值。

回退时移除两处写入配置，重新部署兼容的写入端。保留数据库迁移与现有读取端，保留停用和删除。已有受保护内容后禁止切回纯 R2 或不识别新策略的 Worker。恢复备份后先对账备份以来的权限变更和撤销记录，再恢复访问。

## 本人管理接口

未配置时默认关闭管理功能。测试和生产 API 均已显式设为 `write`。两个环境分别评审。完成子域名和访问权限迁移后，无需新增迁移。

1. 确认 API 与 Viewer 都已启用 `managed`，`VIEWER_BASE_URL` 与 HTTPS API 同源。核对 `MOTE_PUBLISHERS` 映射和使用本人 API 身份的所有客户端及自动化。它们会共享管理权限。仅发布的任务应使用独立身份。
2. 确认发布端应用的 `/api/v1/*` 覆盖 `/api/v1/management`，并核对鉴权后请求能到达 API Worker。在 API Worker 的 `MOTE_MANAGEMENT_SUBJECT` 密钥中设置 **API Access 验证的用户 subject**。不要填邮箱、照搬后台主体或将值写入仓库。
3. 在 `scripts/workers/targets.json` 对应环境设置 `storage.management` 为 `"read"`，同步设置 `apps/api/wrangler.toml` 的 `MOTE_MANAGEMENT_MODE = "read"`。用获准样本验证本人可读、`actions` 为空、写入和其他身份被拒绝。远程 MCP 只增加 `get_publication_settings`。
4. 经批准后两处改为 `"write"`。子域名检查和变更还需匹配站点域名且 `MOTE_SITE_ALIASES = "write"`。访问策略变更还需 `MOTE_ACCESS_WRITES = "enabled"`。用获准样本验收 CLI、两种 MCP、旧修订号冲突与旧版客户端更新。

暂停写入时两处改回 `"read"`，完全关闭时移除两项配置。保留读者校验和已经生效的设置。待设密内容可在后台完成设密。

## 一键访问链接

生产环境采用 `write` 模式，本人可为受密码保护的 Markdown 文档和 Site 生成或重新生成一键访问链接，也可查询状态和撤销链接。新建作品时，只有通过受追踪的发布入口显式请求，才会随发布签发链接。已有作品的访问设置保持不变。`access-test` 保持关闭。

新环境分阶段启用时，四个 Worker 使用同一环境的 D1。

1. 保持 `storage.shareLinks` 和 `MOTE_SHARE_LINKS` 未设置。先部署兼容的 API、Admin、Viewer 和 Site。备份 D1 并演练恢复后，在 0010 之后应用 `packages/storage/migrations/0011_share_links.sql`。确认三张新表为空，原有作品、密码、R2 文件和网址无须转换。
2. 确认实例根域及所有正式 Site 主机都有可用的 HTTPS。`GET /s` 和 `POST /s` 应直达 Viewer，禁止重定向、缓存、Access 登录拦截和请求体日志。`POST /api/v1/management` 沿用本人保护。HTTPS 不完整时保持关闭。
3. 在 `scripts/workers/targets.json` 为目标环境设置 `storage.shareLinks` 为 `"read"`。在 API 和 Viewer 对应环境的 Wrangler 变量中同步 `MOTE_SHARE_LINKS = "read"`。Viewer 还需设置 `MOTE_SITE_DOMAIN` 为实例主机名，并同步 API 的别名配置。Admin 和 Site 使用生成配置。核对两个读取端及本人的 `share-link-capabilities` 响应。此阶段支持查询和兑换，具备访问权限写入能力的本人仍可撤销链接。
   用全新浏览器会话访问带虚构片段的 `/s`，检查经过 CDN 的响应和网络请求。确认 `Cache-Control: no-store, no-transform` 生效，页面只运行由 SHA-256 哈希授权的单个内联脚本，没有统计或检测脚本，并在提交表单前清除片段。检查不通过时保持签发关闭。
4. 确认四个构建都生效后，再把上述三处模式切至 `"write"`。签发要求托管存储、本人管理写入、访问权限写入和发布结果追踪写入均已启用。用获准样本验证受保护创建、别名切换、重新生成、密码与链接会话隔离、到期和撤回。日志和截图不得包含凭据。

回退时先退至 `"read"`，保留撤销能力。若需恢复旧版策略写入方，先撤销已有链接并确认旧授权和在途交接均失效，再关闭兑换。保留数据表和托管读取校验。

## Site 私有草稿

默认关闭。每个环境单独评审。使用隔离存储和明确获准的非敏感样本。

1. 备份 D1 并演练恢复。在 0006 后应用 `packages/storage/migrations/0007_site_drafts.sql`，核对存量指针、别名、读者设置和历史预览。无需重写 R2。保持草稿关闭，先升级所有 API、Admin、Site 实例。直接更新和回滚都须递增 `live_generation`，整站删除须等待草稿写入结束。
2. 核实托管存储、Site 已启用、后台精确路由、通配 HTTPS、本人独立 Access 和 API 对 `/api/v1/sites/*`、`/api/v1/management` 的保护。检查预览主机不会收到 API 和后台凭据。仅 HTTP 无法验收本人预览。
3. 在 `scripts/workers/targets.json` 对应环境的 `storage` 中设 `drafts: "read"`，在 API 对应 Wrangler 配置的 `MOTE_SITE_DRAFTS` 同步填写。`management` 至少为 `read`。API 取两项权限交集，Admin 独立核对本人和托管模式。按 Site、Admin、API 的顺序生成配置并部署。每次生成 Site 配置时自动写入 UTC 毫秒值 `MOTE_SITE_DRAFTS_EPOCH`，此前签发的票据和会话失效。重新开启或回退时必须重新生成配置，不能复用旧部署产物。
4. 在隔离的测试存储中为测试所有者预置一份用后可删除的草稿，包括 D1 目录记录和 R2 对象。保持草稿模式为 `read`，生产环境继续关闭草稿功能。在真实 HTTPS 浏览器中验证本人定位、预览交接、匿名访问 HTML 和资源及 HEAD 均被拒绝、停用测试站点后撤回预览。测试环境单独获批后，才能通过共享草稿模式为 Admin 和 API 开启 `write`。API 写入还需本人管理写权限。验收两份草稿与原地址互不影响、上线不重传、旧草稿阻止上线、丢弃及清理。
5. 暂停写入时，将 API 和 Admin 的草稿模式切回 `read`，本人仍可从后台完成已受理的清理。需要撤销预览时同时关闭 Site 上的草稿开关。尚有草稿或任务时保留兼容写入器和清理器，防止遗漏正式变更或在途草稿。

## 发布结果查询

升级客户端前先验证[能力查询](self-hosting.md#access-部署)。`off` 模式下普通发布可不追踪。`read` 模式下，支持恢复的 CLI 和本地 MCP 查到能力后会停止上传，普通发布也会受影响，需安排维护窗口。旧客户端和不带追踪的远程 MCP 请求仍可能写入。切换到 `write` 后，逐个核实发布身份返回的 `actions`。

默认关闭。测试和生产环境分别评审。Viewer 和 Site 无需配置新开关。

1. 先部署兼容代码并保持关闭。备份 D1、演练恢复，在 0007 后应用 [0008](../../packages/storage/migrations/0008_publication_requests.sql)。验证原有文档与站点发布路径。无需重写 R2。
2. 确认 `/api/v1/*` 同时保护能力查询 `/api/v1/operations` 和下级追踪写入路径，例如 `/api/v1/operations/publish`。保留发布身份映射、OAuth、管理主体及 `/api/mcp` 保护。核对 HTTPS 实例源与 `VIEWER_BASE_URL` 一致。Admin 继续使用独立 Access。
3. 在 `scripts/workers/targets.json` 对应环境的 `storage` 中设 `recovery: "read"`。API 对应 Wrangler 配置的 `MOTE_PUBLICATION_RECOVERY` 同步填写。在 API 的 `[triggers]` 或 `[env.access-test.triggers]` 下设置 `crons = ["*/5 * * * *"]`，分别检查两个环境实际生效的定时任务。使用草稿时重新生成托管后台配置。核对能力响应，验证追踪写入被拒绝。
4. 获批后两处开关改为 `write`。用获准样本模拟提交后断线，验证只生成一个结果、编号不可复用、跨身份隔离、后续版本及删除撤回。已启用[私有草稿](#site-私有草稿)时验证本人重新打开后台后可查回上线结果，无需再次切换。
5. 监控调度、未决记录、清理积压和 D1 增长。每个身份和每个空间分别允许 8 和 64 个在途任务、每小时 30 和 300 个失败记录、每分钟 60 和 600 次状态查询。每轮最多核对 10 条过期追踪请求、10 条过期的未追踪站点上传，并处理 10 个清理任务。执行期限为 15 分钟。确认失败且执行期限已过，再等至少 15 分钟才清理。清空前缀至少 15 分钟后复查。发现迟到对象时重新计时。该机制假设在途写入会在最后一次复查前结束，存储中断超过这个窗口时需排查残留对象。证据不一致时需受控人工核对，不强制重发。

未提供 `operationId` 的同址更新和草稿保存也有 15 分钟的内部执行期限。已有实例在 0008 后应用 [0009](../../packages/storage/migrations/0009_pending_site_uploads.sql)，为定时核对待处理上传建立索引。先升级 Admin，再升级运行定时任务的 API。旧版 Admin 仅检查待处理审计，可能在超时上传仍有文件写入时提前结束整站删除。保持 `read` 或 `write` 和定时任务运行。确认上传清理完成后，从后台续办整站删除。

回退时先将两处开关改回 `read`。保留定时任务、Access 路径、必要的草稿读取权限和兼容代码，等待所有未决操作核实且最后一笔终态的 30 天查询期结束。确认清理与到期处理完成后才能停用调度。保留防复用的编号摘要及迁移。

## Markdown 发布检查清单

Markdown 语法或阅读交互变更使用以下清单。版本差异与升级说明集中在
[Changelog](../../CHANGELOG.md)；[Markdown 指南](markdown.md)描述完整的支持范围。

- [ ] 记录目标源码提交及通过的 CI 检查。
      包括文档检查、Worker dry-run 和 CLI 包验证。
      本地浏览器验收补充 CI，分别记录浏览器、视口与未验证的设备或交互。
- [ ] 对照实现，核对双语指南、支持矩阵及[可发布示例](markdown.md#可发布的验证示例)。
      检查语法、处理限额和回退行为。新增能力需要独立说明时补充示例。
- [ ] 共享解析变化时，组合检查 CLI/本地 stdio MCP 与 Viewer。
      包含受影响结构中的图片，以及代码或纯文本定义中的图片语法示例。
      核对图片发现、去重和原始字节是否保持不变。仅升级 Viewer 无法补回此前发布时遗漏的资产。
- [ ] 验证折叠、标签页、代码复制、图片和脚注的组合。
      检查键盘导航与焦点恢复、窄屏与深色、无 JavaScript 阅读、打印和深链接。
      核对 GET/HEAD CSP 一致性，明确记录未覆盖的部分。
- [ ] 更新[截图清单](../assets/screenshots/README.md)中受影响且仍有用途的截图。
      记录来源与验收限制，保留 `docs/assets/` 中的品牌资产。
      示例正文或打包资产变化时，重新发布并记录新 URL。
      仅 Viewer 样式变化不需要重发，应在上线后验证既有页面。
- [ ] 检查新增依赖或借用资源的许可证。
      记录每项资源的来源、版本和许可证，核对实际分发产物中的所需声明。
- [ ] 推送标签前，准备 CLI 发布版本。
      将相关 `Unreleased` 条目移入带日期的版本章节，确保 CLI 包版本与稳定标签匹配。
      说明客户端/Viewer 的升级顺序及既有文档的呈现变化。
- [ ] 按[验收部署](#验收部署)分别核实四个 Worker 的上线结果。
      记录发布验证所用的客户端版本。
      PR 合并、dry-run 通过或 CLI 发布，都不能证明生产版本与行为。

## 构建失败、重试与回退

先检查受影响 Worker 的 Build 日志和当前部署，记录提交、Build ID、当前版本及目标恢复版本。报告不得包含凭据或私密文档 URL。

| 现象                         | 处理方式                                                                  |
| ---------------------------- | ------------------------------------------------------------------------- |
| 初始化、安装或构建失败       | 修复前置条件；读回当前版本，不仅凭失败 Build 推断线上状态。               |
| 仅一个 Worker 部署成功       | 核对两个版本及兼容性；没有共享事务或整组自动回退。                        |
| 部署超时或结果不明确         | 重试前读回当前版本和流量；部署可能已经成功。                              |
| 构建成功，但基础功能检查失败 | 不接受此次部署，检查路由、运行时行为和 Cloudflare 安全验证（challenge）。 |
| 已有更新提交上线             | 重试前审核旧 Build 是否仍适合执行。                                       |

维护者审核明确目标后，在 Cloudflare Dashboard 执行重试或回退。重试前重新核对当前命令、分支、变量和凭据，不能假定首次运行时的设置已被冻结。回退前选择已知兼容的 Worker 版本，并核对是否有待执行的自动构建会覆盖恢复结果；适合通过源码修正时，使用经审核的 PR。

Worker 回退不恢复 R2 数据或独立管理的 DNS、Access 策略及其他基础设施。分别核对 Route、binding、Secret 与预期状态。不要通过关闭 Access、开放备用发布主机或删除 R2 数据处理部署失败。恢复后重复健康检查、匿名发布拒绝及既有文档/图片检查；真实发布另行按授权验证。

## CLI Release 操作

推送稳定标签前，核对其指向预期提交，且与 `apps/cli/package.json` 版本和非空 Changelog 章节匹配。工作流验证并打包 CLI，核对 npm/tag/Release 身份，经 OIDC 发布 npm，再创建或核对 GitHub Release；不部署 Worker。

Release 失败时，检查原 Actions 运行并保留 manifest、tarball 和结果产物：`mote-release-<run-id>`、`mote-npm-result-<run-id>-<attempt>`、`mote-release-result-<run-id>-<attempt>`。发布结果不明确时先核对 npm/GitHub 再重跑；相同结果可复用，字节或身份冲突则停止。不要移动已发布标签、覆盖资产或添加长期 npm Token 来绕过错误。

`npm publish` 后，工作流最多查询六次仓库；版本尚未出现时，依次等待 1、2、4、8、15 秒，
额外等待合计最多 30 秒，不含请求耗时。仅重试结果查询，不自动重复发布；仓库查询失败、
版本身份或安装包字节冲突会停止核实，不视为“版本尚未出现”。

若仍报 `NPM_OUTCOME_UNKNOWN`，检查运行摘要与结果产物中的 `npmPublish`：
`outcome: returned` 表示发布命令正常返回；`outcome: error` 会附上有限分类，
例如 `NPM_PUBLISH_E403` 或 `NPM_PUBLISH_ETIMEDOUT`，无法识别的错误仍使用通用码。
命令执行结果与发布核实结果分别记录，不输出 npm 原始日志或凭据。决定是否重跑前，
先对照仓库元数据与实际安装包字节。

## 退役旧部署资源

删除前，按当前工作流引用盘点旧 GitHub Environment 凭据、部署变量及 Actions 产物，记录准确目标并取得清理批准。删除 GitHub Secret 副本不等于撤销 Cloudflare Token；须先识别令牌及其他使用方，再单独执行撤销。

保留当前 Workers Builds 凭据、npm Trusted Publishing、GitHub Release 资产、当前 Worker 版本、R2 文档、Access 资源和故障调查仍需要的历史证据。退役 GitHub 部署自动化不代表可以删除测试 Worker 或测试 bucket。

## 迁移历史

<a id="生产域名切换"></a>

迁至 `mote.pub` 的过程见[生产域名切换记录](migrations.md#生产域名切换)。仍使用旧默认域名的客户端请按[迁移到 mote.pub](migrations.md#迁移到-motepub)更新地址并重新授权。

## 文档版本上线

生产配置使用 `write` 模式，仅允许本人在原链接更新 Markdown 或回滚到历史版本。本人还可以在后台私密预览各版本、删除非当前版本。`access-test` 继续关闭文档版本功能。分支部署不执行 D1 迁移。先在本地验证备份与恢复，再按环境分别核对。

1. 逐个环境备份并按序执行至 [0010](../../packages/storage/migrations/0010_document_versions.sql)，核对旧操作数、待处理租约、历史链接与图片，无需搬迁原文。确认四个 Worker 的实际版本，确保 Viewer、API、Admin 和清理任务都已兼容。托管读取必须先执行 Worker 再决定访问权限。
2. 独立评审 API 的 `/api/v1/document-versions` 和 `/api/v1/document-versions/*` 两条 Access 路径。保持原本人映射、受众和 OAuth 配置。将环境目标的 `storage.documentVersions` 与 API 变量 `MOTE_DOCUMENT_VERSIONS` 同步设为 `read`，后台使用生成配置。核对未登录拒绝、本人能力、历史列表和预览。
3. 管理与结果恢复均可写、定时清理正常且只读验收通过后，再将两处设为 `write`。使用获准样本检查同址更新、旧图片撤回、回滚、密码和期限、停用、断线恢复及删除。不要依赖各 Worker 的构建顺序。
4. 回退先恢复 `read` 并核对在途任务，保留结果查询、清理与兼容读路径。直接切回只识别原目录的旧 Viewer 可能暴露已撤回内容。恢复数据库时同步核对 R2。
