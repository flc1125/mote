# 发布 Markdown

普通发布生成新的文档 ID 和 URL。明确要求更新原链接时先核对下文的目标和权限。需要交互脚本时可建议使用 Site。

## 选入口

| 输入                          | 普通发布                                                          | 新建时带密码或期限                                     |
| ----------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| 对话中的 Markdown，无本地图片 | 本地或远程 `publish_markdown`，传 `markdown`，可选 `name`         | `publish_markdown_with_access`                         |
| 文档及本地图片                | `mote report.md --json`，或本地 `publish_markdown_file` 传 `path` | CLI 加创建选项，或 `publish_markdown_file_with_access` |

MCP 的参数放在 `params.arguments`。例如分享本地周报 48 小时，以下是一次 `tools/call` 的 `params`，实际调用时替换路径。

```json
{
  "name": "publish_markdown_file_with_access",
  "arguments": {
    "projectRoot": "/project",
    "path": "/project/report.md",
    "access": { "passwordMode": "none", "expiresIn": "48h" }
  }
}
```

## 上传前

- 从 Markdown 文件所在目录解析图片。检查行内、引用式和 HTML 里的 `img`、`picture`、`srcset`。需要临时落盘时保留相对层级。确认图片也适合分享，尤其留意指向文档目录以外的文件。
- CLI 和本地文件工具按内容去重并上传图片。远程 HTTP(S) 图片保留原地址，不打包。其他本地文档的链接不会自动发布目标文档。需要本地图片时不能用 `--no-assets` 或改发纯文本。
- Markdown 按 UTF-8 计算 ≤ 2 MiB，单图 ≤ 10 MiB，去重后最多 50 个上传资产，整包 ≤ 20 MiB。1 MiB = 1,048,576 字节。支持 PNG、JPEG、WebP、GIF、AVIF。缺图或超限时报告原因，不擅自删减。

## 渲染预期

常用 Markdown、表格、任务列表、脚注、GitHub 风格 Alerts 和指定语言的代码高亮可用。数学公式限 TeX 子集。`mermaid` 仅支持六类静态图表子集，每篇最多尝试渲染四个图表。无效或超出预算的内容可能保留源码。

原始 HTML 仅支持安全子集，不执行脚本、MDX 或交互嵌入。不能上传或直接嵌入原始 SVG。渲染器生成的图表 SVG 经独立清理。发布后按实际条件抽查图片、公式、连线和标签。未查看正文时只确认已创建，不能声称渲染正确。

## 记住文件与更新原链接

先看 `mote doc --help` 或目标 MCP 的 `tools/list`。仅当用户明确要求更新、恢复某版或持续维护时使用本节。没有版本能力、缺少授权、目标不明或旧客户端不支持字段时停止，不要另发副本。

1. 新建且希望长期维护时，用 `mote report.md --link --json`。已有链接从本人后台或可信回执核实原始 ID，再用 `mote doc link report.md "$DOC_ID"`。本地 MCP 用 `link_document`。项目根默认当前目录，可用 `--project` 指定。保密 `.mote/documents.json`，不要上传、手改或提交。发布成功但关联失败时只补本地关联。
2. `mote doc list` 和 `mote doc status report.md --json` 只查本地。对应本地工具 `list_document_links` 和 `get_document_link` 使用绝对 `projectRoot`，单条另传相对 `file`。只采信本机 `linked` 状态。解除用 `mote doc unlink report.md --if-document "$DOC_ID"` 或 `unlink_document` 加 `ifDocumentId`，不改变线上内容。
3. 用 `mote doc versions report.md --json` 或 `list_document_versions` 加 `documentId` 查本人可见的历史。可通过 `before` 继续加载。核实实例、当前内容、`currentVersion`、`revision` 和访问限制。提醒原读者能看到新的正文和图片。过期或待设密不会因更新而解除，停用后不能更新。
4. 用 `mote report.md --update --if-revision "$REVISION" --yes --json` 提交完整文档包。仅指定 ID 时用 `--document "$DOC_ID"` 替换 `--update`，不会改本地关联。MCP 在 `publish_markdown` 或本地 `publish_markdown_file` 的原参数中同时加入 `documentId`、`revision` 和预先保存的新 `operationId`。先确认三个字段均被支持。`*_with_access` 只用于新建。
5. 回滚须经明确确认目标版。使用 `mote doc rollback report.md --version "$VERSION" --if-revision "$REVISION" --yes --json` 或 `rollback_document`（`documentId`、`version`、`revision`、`operationId`）。切换不会覆盖本地文件，也不会生成新版。本人可在后台预览或删除非当前版本。
6. 核对版本、原链接和最新访问状态。并发冲突时重新核实意图，不能自动替换修订号。中断后按[恢复指引](recovery.md)核对操作，禁止重发。
