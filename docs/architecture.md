# Mote 架构

> 本文记录当前架构与核心决策；接口契约以[发布协议](protocol.md)为准，安全约束以[安全模型](security.md)为准，鉴权配置以[鉴权指南](zh-CN/authentication.md)为准。理解与维护项目不依赖未随仓库发布的内部计划文档。

## 总览

生产环境有四个 Worker。API 接收发布和管理请求，Viewer 渲染 Markdown，Site 按版本提供静态文件，Admin 供本人管理内容。以下是 Markdown 的发布和读取路径。

```text
      CLI / MCP client                           Browser
             │                                      │
     mote.pub/api/*                            mote.pub/*
             │                                      │
     Cloudflare Access                              │
             ▼                                      ▼
          mote-api                             mote-viewer
             │                                      │
             └──────────────────┬───────────────────┘
                                │
                ┌───────────────┴───────────────┐
                ▼                               ▼
         D1  mote-catalog               R2  mote-documents
```

生产和测试环境的 API、Viewer 均已切换到 `managed`，分别使用独立的 D1 和 R2。完成[目录迁移](../scripts/migrations/README.md)后，D1 保存发布索引、访问状态、操作记录和清理任务。旧文档保留原 R2 路径，新文档写入 `managed/documents/`。两者的公开地址格式相同。

`apps/admin` 是独立的个人管理 Worker，使用专属的 Access 应用。后台从同一空间的 D1 索引统一检索 Markdown 和 Site，可按类型、状态和收藏筛选。站点详情按版本号倒序分页，预览在独立主机打开。管理名称和备注仅本人可见。迁移期间后台只读，完成切换后可启用管理写入。

发布者通过 CLI 或 MCP 提交请求。Cloudflare Access 校验 OAuth 或 Service Token，API 通过 `packages/access` 验证签名断言，再按 `MOTE_PUBLISHERS` 映射发布者。Skill 指导客户端选择操作，不持有独立权限。

读者默认凭链接访问。托管模式下，Viewer 和 Site 在读取正文或文件前检查发布状态、有效期和读者授权。停用、到期或密码要求会影响访问。撤销发布者登录不会自动撤销读者会话。

服务端未配置 `MOTE_AUTH_MODE` 时，使用 `token` 模式。仓库生产部署配置显式选择 Access。
客户端的模式选择规则与服务端不同，详见[鉴权指南](zh-CN/authentication.md)。

API 和 Viewer 共用根域。`/api/*` 交给 API，Markdown 发布使用 `POST /api/v1/publish`，新建站点使用 `POST /api/v1/sites`。支持中断恢复的 CLI 和本地 MCP 在写入前通过 `POST /api/v1/operations` [查询能力](zh-CN/self-hosting.md#access-部署)。该查询在追踪关闭时也需要通过发布鉴权。

## 核心原则

Markdown 与[静态站点](#静态站点)的发布方式决定了同一链接下的内容能否更新。

- 普通 Markdown 发布创建新文档和新链接。启用文档版本管理后，本人可显式更新原链接。R2 保留原文、上传的图片和清单，Viewer 按需渲染 HTML。渲染器或主题更新可能改变外观，远程图片依赖外部站点。
- 同址更新 Site 时，API 保存新快照并切换正式版本指针。站点地址和已有访问限制沿用原值。保存草稿只供本人预览，上线前不改变正式版本。
- 纯 R2 模式可以在 Viewer 执行前使用缓存。托管模式下页面访问依赖 D1 和 R2。参见[边缘缓存](#边缘缓存)。

## Worker 划分

| Worker        | 路由               | 职责                                        | 访问                                           |
| ------------- | ------------------ | ------------------------------------------- | ---------------------------------------------- |
| `mote-viewer` | `mote.pub/*`       | 文档、图片、读者解锁、首页和健康检查        | 按文档策略提供内容                             |
| `mote-api`    | `mote.pub/api/*`   | REST 发布、远程 MCP、本人管理及操作结果查询 | 发布身份验证，管理另核实本人，健康检查公开     |
| `mote-admin`  | `admin.mote.pub/*` | 链接管理、草稿预览授权和版本操作            | 独立 Access 应用，仅限本人                     |
| `mote-site`   | `*.mote.pub/*`     | 站点、别名、版本预览和草稿预览              | 正式内容遵守站点策略，私有草稿需要本人预览授权 |

生产 API 与 Viewer 共用私有 R2 桶 `mote-documents` 和 D1 数据库 `mote-catalog`。启用 Site 或 Admin 时，需绑定同一环境的 `DOCUMENTS` 和 `CATALOG`。Site 处理公开文件，Admin 只处理本人管理操作，二者独立构建和验收。

## 静态站点

[自定义子域名](zh-CN/deployment.md#自定义子域名)由实例选择开启。`sites.hostname` 和 R2 前缀继续使用随机 ID。D1 的 `site_aliases` 按完整主机名摘要唯一，每站至多一个 `bound` 名称。新建与首版一同提交。改名或解绑时，曾用名以 `reserved` 状态留给本站。永久删除时清除站点关联和明文，只保留 `retired` 占用记录。别名变更推进修订号和站点变更序号，不创建部署。

`apps/site` 与 `apps/admin` 默认使用本地模拟配置。[上线配置](zh-CN/deployment.md#托管模式上线检查)按环境生成，后台的精确主机、Origin、检索链接和版本操作均与该环境的根域绑定。启用 Site 时，API 与 Viewer 均须处于 `managed` 模式。API 和 Site 共用 D1 `CATALOG`、私有 R2 `DOCUMENTS` 和 `MOTE_SITE_DOMAIN`。API 要求 `VIEWER_BASE_URL` 等于该域的 HTTPS 源。

生产和测试环境均已启用 Site 发布、版本管理、私有草稿和发布结果恢复。两个环境的 API 各自每 5 分钟执行一次对账。后台仅允许本人登录，并已开启 Markdown 管理写入。

CLI 与本地 stdio 共用文件扫描、凭据和 REST 上传逻辑。远程 MCP 只接收文本。`publish_html` 把正文作为唯一的 `index.html`，复用 API 的站点校验和提交路径。两端共用发布回执。文件路径和用于筛选待核对记录的 `projectRoot` 仅由本地工具处理。只有明确给出 `siteId` 才更新，省略时新建。发布操作按实际身份记账，跨工具接手仍须在同一空间重新鉴权。详见 [MCP 协议](protocol.md#mcp-发布)。

API 为每次新建预留站点、部署、预览和操作记录。文件以只创建方式写入 `sites/<site-id>/deployments/<deployment-id>/files/`，最后写入同级的 `manifest.json`。D1 在一次批处理中确认部署、设置当前指针、记录操作并激活站点。提交结果不明时，已追踪的写入按原操作编号查询，未追踪的写入由本人核实后再处理。未激活的内容保持私有。

Site Worker 在 `*.mote.pub/*` 下用 GET、HEAD 提供已登记的单层站点和独立预览文件。专用 POST 路径负责读者授权和草稿预览交接。每次请求检查 D1 状态、部署清单和文件大小，响应使用 `no-store`。保留 `admin.mote.pub/*` 的精确路由，根域 Viewer 与 API 保持原路由。上线前须另行核验泛域名、证书、Access 和 [Cookie 隔离](security.md#静态站点隔离)。

启用更新和回滚前，在现有目录库应用 [迁移说明](../scripts/migrations/README.md#cutover-order)中的 `0002_site_versions.sql`。API 按已验证身份和空间读取当前部署与修订号，校验上传后记录操作，写入全新的快照前缀。D1 在同一批处理中核对修订号、登记版本、更新当前部署、记录操作者和递增修订号。并发失败方的文件无法通过站点或预览访问。提交回执丢失时，服务端核对原操作的结果。

回滚前，Admin 校验目标版本属于本站、已提交、文件数量和体积与记录一致，并逐个核对 SHA-256。回滚保留所有快照，只更新当前指针、站点元数据和审计记录。版本号按历史最高值继续递增。

`0003_retired_previews.sql` 保留已删除预览的地址摘要。删除历史版本时，D1 在同一事务中校验站点、修订号和当前指针，撤销目标预览并登记部署级清理任务。删除整站时先阻断对外访问，等已登记的上传结束，再按站点前缀清理所有快照和未提交的残留文件。两类任务都分批清理并复查前缀。完成后保留防复用的地址摘要和审计记录，单版本删除还保留版本序号。

每次读取只访问本次选中的快照。切换前打开的页面可能在后续请求中读取新版同名资源。建议构建时在资源名中加入内容哈希，需要固定版本时使用独立预览地址。

此版站点写入端需要 `0004_site_changes.sql`。站点发布、回滚和管理操作在修改修订号的同一条 SQL 中写入递增的变更序号。索引保留已删除记录的序号。远程 MCP 的站点 ID 在 JSON 内，因此启用 Site 后每个通过鉴权的 MCP JSON 请求会在读流前多一次 D1 索引查询。解码后只核对目标的变更序号，阻止慢请求覆盖期间已生效的版本，再用原修订号保护文件写入及指针切换。所有写入端升级完成后才能开放远程更新。

### 草稿与正式版本

[草稿协议](protocol.md#site-草稿)使用同一站点的版本序列和独立的 `site_drafts` 表。R2 只写一次，最后写清单。只有关联了草稿记录的 `pending` 部署可供本人审阅。普通读取、历史预览和回滚仅使用 `committed` 部署。删除中记录以 `deployments.state` 为准，清理后留下版本占位。

每次正式切换都将 `sites.live_generation` 加一。保存草稿记录基准部署和当时的代次。上线前核对修订号、基准和每个文件摘要，再在同一 D1 批处理中提交部署、切换指针、更新元数据并删除草稿与临时授权。管理设置和别名沿用原值。回滚到同一版本仍会让旧草稿过时。丢弃先撤回预览、创建清理任务，再分批删除文件。整站删除等待在途保存结束。

### 发布中断后的核对

[可查询的写入](protocol.md#发布结果查询)先将实例和客户端操作编号的摘要唯一写入 `publication_requests`。执行权限时 15 分钟。业务预留在同一 D1 批次中绑定内部审计及目标，最终批次同时确认审计、可见状态和追踪结果。任何必需条件不成立时事务回滚。R2 中即使已有完整清单，也不能单独证明提交。

没有客户端编号的站点更新和草稿保存直接使用 `operations` 的预留时间计算 15 分钟执行期限，不生成查询回执。Worker 每次写 R2 前检查期限，D1 提交时独立核对。定时任务只接管没有追踪请求、尚未登记部署的过期上传，在同一事务中将审计标为失败并登记清理任务。整站删除同时等待在途审计和未完成的上传清理任务，直到最后一次复查确认没有迟到文件。

查询用原身份读取一次提交和当前指针，不接管上传或补切版本。独立的 API 定时任务收回超时执行权并按审计和对象状态对账。证据不足时保留待核对状态。只有确认失败后才登记 `publication_cleanup`，经过在途写入等待期，再清理这次操作独占的对象前缀。已提交结果自终态起可查 30 天。永久删除或丢弃时撤回回执，查询期结束后仅保留防复用的编号摘要。

## 构建、部署与包发布

GitHub Actions 在 PR 和 `main` 推送时执行质量检查；Cloudflare Workers Builds 独立监听 `main`，分别构建、部署 `mote-api` 和 `mote-viewer`。稳定 `vX.Y.Z` 标签只触发 npm 与 GitHub Release，不部署 Worker。

两个 Worker 没有跨服务部署事务，部署期间可能短暂运行不同版本。跨 API/CLI/Viewer 的变更须采用向后兼容的两阶段发布。
验收时，核对同一源码 SHA、各自构建与版本，以及生产基础功能检查结果。GitHub CI 成功不代表部署完成。

API 和 Viewer 使用仓库中的 Wrangler 部署配置。Admin 与 Site 的配置按环境从 `scripts/workers/targets.json` 生成，需要独立部署和验收。Cloudflare 管理构建连接与凭据，运行时密钥单独配置。回退 Worker 不会恢复 D1、R2 或 Access 策略。详见[部署操作手册](zh-CN/deployment.md) / [English operations guide](deployment.md)。

## R2 数据模型

文档的每个版本保存一个不可变 Bundle。原始版本的目录示例如下。

```text
documents/
└── 7Vk3mQ9x2NFaP4Ls/
    ├── document.md      # 原始 Markdown（source of truth）
    ├── manifest.json    # 元数据 + commit marker（最后写入）
    └── assets/
        └── Aq8K3pLm92Xq # 本地图片等资产，随机 ID，不暴露原始文件名
```

- **Document ID**：16 字符 Base58（约 94 bit 熵，`crypto.getRandomValues()`），本身即 Capability URL 的 secret。
- **Asset ID**：12 字符 Base58。
- **原子发布**：写入顺序为 assets → `document.md` → `manifest.json`。托管 Viewer 先查 D1 的当前版本及权限，再核验该目录的清单。新版本在 D1 提交前不可见。

## 渲染与缓存

### 共享解析

CLI 与 Viewer 共用 `@mote/core` 的 `documentSyntax`，保持图片扫描与正文渲染一致。共享规则识别：

- 脚注，以及不会解释图片语法的代码和数学区域。
- 扩展提示块与内容标签组。
- 图片宽度与图注。
- 文本高亮、定义列表和文档内缩写。

### 正文与组件

Viewer 在请求时用 markdown-it 将 Markdown 渲染为 HTML，支持表格、删除线、任务列表和脚注。
原始 HTML 经白名单净化器处理，详见[安全模型](security.md)。本地图片引用按 manifest 重写为 `/{document-id}/a/{asset-id}`。

提示块使用受控类型和纯文本标题，与 GitHub Alerts 共用视觉样式。折叠使用原生 `details/summary`。
标签组先输出全部面板和可链接标题，脚本初始化成功后才添加 tabs 语义并隐藏未选面板。
标签组与提示块共用源码长度、嵌套层级和组件数量限额，详见[渲染预算](zh-CN/markdown.md#渲染预算)。

### 阅读操作

固定导航脚本处理目录、标签切换、深链接展开及打印后的状态恢复。
缩写输出静态 `abbr`，定义与匹配受文档级限额约束。
脚注预览只复制已净化 DOM 的静态子集，移除 ID、控件和运行时状态。复杂或超限内容使用原脚注链接，文末脚注与回链始终保留。

主题默认跟随系统（`prefers-color-scheme`）。读者点击页面顶部的主题按钮，打开菜单后选择 Auto、Light 或 Dark。
Light 和 Dark 选择存入 `localStorage["mote-theme"]`；Auto 清除该值并跟随系统。
固定脚本在首帧前设置 `<html data-theme>`，避免主题闪烁。禁用 JavaScript 时跟随系统主题；打印始终使用亮色配色。

页面工具由另一个固定脚本提供：

- 复制页面链接时使用规范 URL，移除 hash 和 query。
- 复制 Markdown 时保留原始正文、隐藏元数据、注释及图片路径。剪贴板不可用时，支持原生 dialog 的浏览器提供只读源码框供手动复制。
- 返回顶部按钮在滚动约两屏后出现，并避开桌面目录侧栏。

标题锚点由导航脚本处理。浏览器提供剪贴板 API 时，点击锚点复制章节链接而不跳转；否则保留普通页内跳转。

禁用 JavaScript 时，页面工具保持隐藏，标题锚点仍可跳转，正文完整可读。
浏览器没有剪贴板 API 时，复制页面链接按钮隐藏，但返回顶部仍可使用。
脚本按精确 CSP 哈希授权，GET 与 HEAD 的策略一致。

### 边缘缓存

纯 R2 模式使用 Workers Cache。文档边缘缓存 1 年，图片资产使用 `immutable` 缓存。
保留默认的「Worker Version 纳入 Cache Key」行为。Renderer/Theme 发布新版本后自动使用新缓存，无需清除旧缓存。

在 `migrating` 和 `managed` 模式下，Viewer 禁用执行前缓存，对正文和图片先查 D1，再读取清单。响应使用 `no-store`。开放停用和删除前必须清除历史边缘缓存并复核所有访问路径。已经下载或保存在浏览器中的内容无法收回。

## 安全要点

- 图片宽度和图注在共享解析层处理，保持原始引用及上传去重。图片查看器是固定脚本的渐进增强：原生 dialog、焦点恢复、适应窗口/原始尺寸，跳过链接、行内和响应式 picture 图片；不增加用户 HTML 权限。
- Markdown 中的原始 HTML 经过白名单净化。CSP 仅允许按哈希授权的固定脚本，禁用脚本仍可阅读正文。独立 Site 会运行发布者提供的 JavaScript，依靠[主机和凭据隔离](security.md#静态站点隔离)保护其他服务。
- Markdown 上传图片按文件头特征字节校验，不接受 SVG。生成的图表 SVG 单独净化。
- 单次 Markdown 文档包和 Site 快照上限均为 20 MiB。Markdown 最多上传 50 个去重后的图片，站点最多 200 个文件，包含入口文件。Access 模式绑定 issuer、AUD 和 API 主机。
- CLI 与本地 stdio 共享 Mote 凭据存储、刷新锁与发布管线；Codex 独立保存自己的 OAuth 凭据。远程 MCP 每次独立鉴权。托管模式下，发布身份由服务端映射至空间和操作人，管理权限另行验证。

详见 [发布协议](protocol.md)与[安全模型](security.md)。

## 历史章节引用

源码注释中的 `baseline §…` 是早期设计文档的历史编号，不再代表另一个权威来源。按主题查阅以下公开文档；这些编号无需恢复内部 `.docs` 文件即可理解：

| 历史编号                   | 当前参考                                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| §3、§5、§8.2、§10–§12、§54 | 本文的核心原则、Worker 划分与 R2 数据模型；[协议](protocol.md)的 ID 格式与服务端处理                                                         |
| §13–§18                    | [协议](protocol.md)的请求、服务端处理与响应；[安全模型](security.md)的上传侧防护                                                             |
| §20–§23                    | [CLI](zh-CN/cli.md)的配置、参数与资产处理方式                                                                                                |
| §24、§26–§36、§42          | 本文的渲染与缓存；[协议](protocol.md)的公开访问；[安全模型](security.md)的防泄露与 XSS 防护；渲染细节由 `packages/renderer/src` 及其测试维护 |
| §38                        | [鉴权指南](zh-CN/authentication.md)及[安全模型](security.md)的发布鉴权与凭据管理                                                             |
| §43、§45、plan 002 Phase 1 | [MCP（英文）](mcp.md)的远程无状态协议、本地工具与共享发布管线                                                                                |
| §47、§52、§53、§65.14      | [自托管](zh-CN/self-hosting.md)的健康检查与部署配置；本文的渲染与缓存；当前兼容日期以 Worker 配置为准                                        |
| §57–§59                    | [安全模型](security.md)的 XSS 回归测试；`apps/api/src/m3.integration.test.ts` 与 `apps/cli/test/e2e.test.ts` 的集成测试契约                  |

## Markdown 同址更新

[文档版本迁移](../packages/storage/migrations/0010_document_versions.sql)在 `publications` 上保存 `document_version` 与 `document_max`。两者为空的原始文档继续读取旧目录，其逻辑版本为 1。第一次更新验证原文与图片后，在一次 D1 提交中将原目录和新目录登记到 `document_versions`。无需搬迁原始对象。之后的读取必须找到属于该文档的已提交版本，指针失效时拒绝读取。

候选版本使用独立的 `managed/document-versions/<id>/<audit-id>/`，依次写入图片、原文和清单。公开读取只使用当前清单。`document_asset_ids` 保留同一文档内旧图片 ID 的占用。提交时核对修订号与操作租约，原子更新指针、摘要、审计和回执。回滚只切换指针，后续版本号从历史最大值递增。历史预览仅通过 Admin 的本人请求加载，禁用脚本与主动外部请求。

单版删除先标记为删除中，按版本独立目录清除。整篇删除先停读，等待在途上传和迟到写入清理，再移除初始目录、后续版本和关联记录。维护任务始终依据失败操作的独立目录清理。已提交的版本不得按孤立文件清理。
