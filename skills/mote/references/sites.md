# 发布 HTML 和静态站点

## 选择要上传的成品

| 成品                   | CLI                     | 普通 MCP 工具                       | 设密或限时新建                  |
| ---------------------- | ----------------------- | ----------------------------------- | ------------------------------- |
| 自包含的 HTML 文本     | 保存为单页后使用下一行  | `publish_html`，传 `html`           | `publish_html_with_access`      |
| 独立 HTML 文件         | `mote page.html --json` | 本地 `publish_html_file`，传 `path` | `publish_html_file_with_access` |
| 多页或带本地依赖的站点 | `mote ./dist --json`    | 本地 `publish_site`，传目录 `path`  | `publish_site_with_access`      |

单页入口只产生 `index.html`，同级文件不会自动上传。目录入口的根必须有 `index.html`。本地 MCP 优先传绝对路径。若目录名为 `mcp`，使用 `mote ./mcp --json` 或 `mote publish mcp --json`，避免启动 stdio 服务。

## 本地检查

先核对 `mote site --help` 或本地 MCP 的 `tools/list`。离线检查和项目关联分别判断支持情况。远程 MCP 不提供本地工具。

- 检查用户指定的文件或完整构建目录。CLI 用 `mote site check ./dist --json`，本地 MCP 用 `check_site_files`，传绝对 `path`。本地 Site 上传前有此能力就先检查。只做检查时到此结束，不需要登录、关联项目或访问任何网址。
- 读取 `ok`、`issues`、`coverage` 和排除统计。CLI 退出码 0 可能仍有警告，1 表示有阻塞问题，2 表示无法完成检查。MCP 调用成功也可能返回 `ok: false`。缺文件、错误或检查中断都要先处理，不能改用旧入口跳过检查。
- 复核 `EXTERNAL_RESOURCE`、`EXTERNAL_BASE`、`EXCLUDED_FILES` 和 `UNRESOLVED_REFERENCE` 对可用性和隐私的影响。用户已接受的一般外部依赖无需反复询问。关键引用未确定或可能包含私密数据时先停下。
- 只有客户端缺少检查功能时才按下节手动核对。工具只检查本次静态快照，不能替代敏感内容审查或浏览器验收。产物有变化要重查。

## 上传前看实际产物

1. 有现成产物时核对是否为本次版本。需要构建时先读项目说明和脚本，按授权范围构建。选择实际静态输出目录，不能为补一个依赖扩大到整个仓库。Mote 只托管静态文件，不能提供服务端渲染、数据库、私密环境变量或应用后端。
2. 检查目录清单，留意凭据、配置、调试产物、私有数据和未被页面引用但仍会上传的文件。软链接不可用。隐藏路径、源码映射和部分敏感文件会被排除，不能依赖排除规则保护所有秘密。
3. 从入口和关键子页核对脚本、样式、图片、`srcset`、字体和导航。留意 `base`、CSS 的相对路径、大小写、`localhost` 和 `file:`。`/help/` 对应 `help/index.html`，`/help` 不会自动补斜线，深链刷新也没有 SPA 路由回退。
4. 例如入口引用 `./site.css`、`./app.js`、`/help/`，实际只有入口和 CSS。目录可以打包，仍缺 `app.js` 和 `help/index.html`。指出两项并停止上传。补齐后重新检查完整目录，不单发入口。
5. HTML、HTM、CSS、JS、MJS、JSON、WOFF、WOFF2、PNG、JPEG、WebP、GIF、AVIF 可上传，不支持独立 SVG 文件。含入口最多 200 个文件，单文件 ≤ 10 MiB，按路径累计整包 ≤ 20 MiB。文本按 UTF-8 字节计算。超限时报告具体项目。

静态阅读只能覆盖实际检查的部分。不要自动下载外部依赖。动态请求、浏览器交互及第三方 API 另行验证。需要先预览时，按验收指引在本地检查后停下。

## 新建或复制

省略 `--site` 和 `siteId`。用户明确要求新建并指定前缀时才用 `mote ./dist --subdomain weekly --json`，或在 MCP 的 `arguments` 中加 `"subdomain": "weekly"`。只传前缀。先检查工具是否支持该字段。别名更容易被猜到，名称不可用时停止，不擅自去掉或更换。

另发一份使用已获准的本地成品，新站不继承原站身份和策略。不要复用原站 ID 或占用原别名。若原站有访问限制，先确认副本的保护要求。

## 在本机记住或找回站点

仅使用用户指定的项目根，CLI 默认当前目录，可加 `--project <root>`。本地 MCP 一律传绝对 `projectRoot`。一个根只对应一个站点，不能搜索父目录、按发布时间推测或直接相信项目文件。非默认实例按用户指定或现有配置选择，禁止从 `.mote/site.json` 读取参数来切换 API 或身份。

| 操作                             | CLI                                                 | 本地 MCP                                                   |
| -------------------------------- | --------------------------------------------------- | ---------------------------------------------------------- |
| 查看本地记录                     | `mote site status --json`                           | `get_site_link`，传 `projectRoot`                          |
| 保存可靠回执或本人独立核实的目标 | `mote site link "$SITE_ID" --directory dist --json` | `link_site`，传 `projectRoot`、`siteId` 和相对 `directory` |
| 明确要求解除本地关联             | `mote site unlink --if-site "$SITE_ID" --json`      | `unlink_site`，传 `projectRoot` 和 `ifSiteId`              |

- “新建并记住，以后继续更新”时先查看状态。无冲突才检查并发布一次。核实成功回执后，按同一实例和实际产物目录单独关联。已上线但关联失败时仍交付回执，暂停写入。可只读复查，确认原因已消除后仅补关联，不重发。结果未知时不能写关联。
- 临时发布、另发副本、单文件、Markdown、远程文本或项目根不明确时，不自动保存关联。纯关联操作无需上传。解除本地关联不会删除线上站点或解除别名。
- “更新这个项目原站”时，只有 `status: "linked"` 才可从 `link` 取 `api`、`siteId` 和 `directory`。核对实例，再用同一实例的 `mote access show site "$SITE_ID" --json` 或 `get_publication_settings`（`kind: "site"`，`id` 取站点 ID）确认 ID、当前别名、版本、状态和访问策略。用户给出的 ID、别名或目录与项目记录及线上设置冲突时，先请本人核实。无法读取或身份不符时停止自动找回。此查询不会锁定版本。
- `unlinked`、`unverified` 或旧版缺少关联功能时，请从可信回执或本人独立确认的 ID 重新核实目标。旧版仅按路径确认的项目和放回原路径的副本也会显示 `unverified`。不能直接重新关联来消除警告。仅有发布权限的客户端仍可用已独立核实的明确 ID 更新。
- 只管理设置时按管理指引继续，无需本地产物。内容更新时按 `directory` 定位，`directoryExists: false` 表示需先准备产物，不能改传项目根。确认专用静态目录时才用 `.`。检查后若目录、关联或实例发生变化，重新核实。

## 已有站点的线上草稿

“先看看”只在本地预览。本人明确要求上传草稿后，核对同一实例的本人 OAuth、站点 ID、线上设置和完整产物。只有已上线且仍启用的 Site 可以保存。新站、Markdown、缺少草稿能力或无本人权限时停在本地。不要新建公开副本、使用普通发布工具或修改项目关联。

1. **保存一次。** 目录用 `mote ./dist --site "$SITE_ID" --draft --json`，单页改用文件路径。本地 MCP 用 `save_site_draft`，传 `siteId` 和绝对 `path`。两种 MCP 均可用 `save_html_draft`，传 `siteId` 和独立 `html`。不带别名、密码或期限。单页上线后会移除其他文件，先核实影响。需要再改稿时另存一份。收到 `status: "draft"` 就交付本人入口，等待明确上线指令。
2. **选定已审阅的内容。** `mote site drafts "$SITE_ID" --json` 或 `list_site_drafts`（`siteId`）。按需把 `nextBefore` 传给 `--before` 或 `before`，翻页时核对同一 `revision`。对照 `version`、`deploymentId`、保存时间和基准版本。目标不唯一时列出候选让本人选，不能默认最新。核对该条的 `actions`、`liveVersion`、原网址、别名与当前访问设置。已过期或待设密的站点上线后读者仍无法访问，操作前明确提醒并保留限制。
3. **只执行获准的一步。** 本人确认后用 `mote site promote "$SITE_ID" --version 5` 上线选中的第 5 版，或用 `mote site discard "$SITE_ID" --version 5` 丢弃它。非交互操作还需 `--if-revision <r> --yes --json`，用已核对的修订号替换 `<r>`。MCP 对应 `promote_site_draft` 或 `discard_site_draft`，均传 `siteId`、`deploymentId`、`version` 和 `revision`，丢弃另传相同的 `confirmDeploymentId`。直接使用服务器快照，本地文件即便变化也不重新打包。
4. **处理变化。** `stale: true` 表示正式版发生过切换，仍可按权限审阅或丢弃。先核对当前正式版，需要时经授权另存草稿。`cleanupPending: true` 表示已撤回、文件仍待清理，由本人从 Admin 继续。停用后可查记录或丢弃，恢复后重新打开预览。已上线过的版本走 Admin 历史管理。

## 在原网址更新

从同一实例的可靠回执、本人核实的原始地址 `https://<siteId>.<实例域名>/` 或 Admin 获取 `siteId`。不同授权身份可以接续更新同一空间的站点。只有别名且没有明确关联的项目时，请本人从 Admin 核对 ID。用户已独立指定可靠目标时，无需为上传额外取得管理权限。从本地项目自动找回目标时，须先完成上节的线上核对。不能拿预览地址、`deploymentId` 或文档 ID 代替。

一次更新会**完整替换当前版本**，未提交的旧文件不再可用。把多文件站点改成单页前确认移除其余文件的影响。使用普通发布工具，不能混用新建别名或创建时的保护选项。以下 CLI 和 MCP 选一种。

```sh
mote ./dist --site "$SITE_ID" --json
```

以下是 `tools/call` 的 `params`。把示例路径和占位 ID 替换成核实的值。`siteId` 必须和 `path` 同在 `arguments` 里。单页文本更新同理，使用 `publish_html` 并传 `html` 与 `siteId`。

```json
{
  "name": "publish_site",
  "arguments": { "projectRoot": "/project", "path": "/project/dist", "siteId": "<siteId>" }
}
```

核对回执的站点 ID 与固定网址。若本地 MCP 提示排除文件，说明受影响的资源，隐藏敏感路径。CLI 的 JSON 不含排除清单，不要为了查看进度或排除项重复发布。
