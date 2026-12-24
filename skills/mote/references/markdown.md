# 发布 Markdown

每次发布都生成新的文档 ID 和 URL。不能用 Site 更新命令覆盖文档。用户需要交互脚本或始终沿用同一网址时，可说明 Site 的区别，先确认是否改用 Site。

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
