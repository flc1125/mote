# 发布 HTML 和静态站点

## 选择要上传的成品

| 成品                   | CLI                     | 普通 MCP 工具                       | 设密或限时新建                  |
| ---------------------- | ----------------------- | ----------------------------------- | ------------------------------- |
| 自包含的 HTML 文本     | 保存为单页后使用下一行  | `publish_html`，传 `html`           | `publish_html_with_access`      |
| 独立 HTML 文件         | `mote page.html --json` | 本地 `publish_html_file`，传 `path` | `publish_html_file_with_access` |
| 多页或带本地依赖的站点 | `mote ./dist --json`    | 本地 `publish_site`，传目录 `path`  | `publish_site_with_access`      |

单页入口只产生 `index.html`，同级文件不会自动上传。目录入口的根必须有 `index.html`。本地 MCP 优先传绝对路径。若目录名为 `mcp`，使用 `mote ./mcp --json` 或 `mote publish mcp --json`，避免启动 stdio 服务。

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

## 在原网址更新

从同一实例的可靠回执、本人核实的原始地址 `https://<siteId>.<实例域名>/` 或 Admin 获取 `siteId`。不同授权身份可以接续更新同一空间的站点。仅有别名时请本人从 Admin 核对 ID。已有可信目标时，无需为了更新内容额外取得管理权限。需要核对当前别名、访问限制或版本时，才用可用的管理工具读设置。不能拿预览地址、`deploymentId` 或文档 ID 代替。

一次更新会**完整替换当前版本**，未提交的旧文件不再可用。把多文件站点改成单页前确认移除其余文件的影响。使用普通发布工具，不能混用新建别名或创建时的保护选项。以下 CLI 和 MCP 选一种。

```sh
mote ./dist --site "$SITE_ID" --json
```

以下是 `tools/call` 的 `params`。把示例路径和占位 ID 替换成核实的值。`siteId` 必须和 `path` 同在 `arguments` 里。单页文本更新同理，使用 `publish_html` 并传 `html` 与 `siteId`。

```json
{
  "name": "publish_site",
  "arguments": { "path": "/project/dist", "siteId": "<siteId>" }
}
```

核对回执的站点 ID 与固定网址。若本地 MCP 提示排除文件，说明受影响的资源，隐藏敏感路径。CLI 的 JSON 不含排除清单，不要为了查看进度或排除项重复发布。
