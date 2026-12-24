# 找回一次发布的结果

“刚才断了，帮我看看发出去没有”只授权查询。不要重新打包、提交、切换版本或修改分享设置。

## 上传前留好编号

适用于新建 Markdown、新建 Site、同址更新、保存草稿和草稿上线。每次写入各用一个新编号，保存和上线分开。改名、改密、续期、回滚、丢弃和删除按[失败处理](troubleshooting.md)核对。

- 已支持的 CLI 和本地 MCP 会在可追踪时先保存私有待核对记录。若必须能恢复，事先保留小写 UUID v4，CLI 传 `--operation-id "$OPERATION_ID"`。自动化显式带编号后若被拒，不能去掉参数再提交。
- MCP 先检查 `tools/list`。写工具须接受 `operationId`，且提供 `get_publication_operation`。远程调用前必须自己留好编号，可从 `new_publication_operation_id` 取得。该工具只生成编号。把它放在写工具的 `params.arguments.operationId`。JSON-RPC 请求 ID 和进度标识都不能用来恢复。
- 在私有任务上下文保留实例、动作、编号和核对目标所需的最少信息。编号不进 URL、项目文件、公开回复或共享日志。不要保存原文、图片、密码或凭据。核对首次回执的编号、目标、版本和保护条件。

## 中断后只查原操作

在同一实例以原身份执行。自托管命令另加 `--api "$API_ORIGIN"`。第一行只读本机记录，已知编号时直接用第二行。

```sh
mote operation pending --json
mote operation status "$OPERATION_ID" --json
```

本地 MCP 可用 `list_pending_publication_operations`。按项目过滤时传绝对 `projectRoot`，CLI 用 `--project <root>`。本机列表只代表缺少确认。多条记录不能直接取最新一条。用本次任务的编号和目标核对，无法确定时请本人确认。远程 MCP 没有本机列表。

以下仅示范查询参数，替换为本次保留的编号。

```json
{
  "name": "get_publication_operation",
  "arguments": { "operationId": "e22a7830-463b-4907-84a3-688966042044" }
}
```

查看 CLI JSON 或 MCP `structuredContent.status`。工具成功返回只说明查询已完成。

| 结果        | 下一步                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `committed` | 核对动作和 `receipt` 中的原对象、版本、访问摘要，再看 `current`。若 `receiptAvailable: false`，只说明曾提交，无法再交付回执 |
| `pending`   | 可按 `retryAfterSeconds` 退避，只查原编号，最多再查三次。仍无结论就保留记录                                                 |
| `failed`    | 已确认未提交。说明错误，先修正并复核授权、目标和最新修订。允许再次提交时另用新编号                                          |
| `unknown`   | 仍无法确认。可能未登记、身份不匹配或已过查询期。请本人通过 Admin 或审计核实，不能推断失败                                   |

查询出错、编号或目标不符时保留记录并停止。收到 `OPERATION_ID_REUSED` 表示编号已使用，查到的成功可能属于另一份任务。没有编号、没有查询能力或旧版发布时按[原有流程](troubleshooting.md)核实，不能追溯补登记。

## 只补未完成的步骤

- `receipt.version` 是这次提交的版本。比如它为 5，`current.liveVersion` 为 6，就说明本次提交了第 5 版，现在是第 6 版。不要重发第 5 版。只用核实后的当前别名和预览入口。访问条件不明时先由本人复核。
- 找回新站后，只有原先获准且项目根、产物目录、实例和现有关联均核实一致，才按[项目关联](sites.md)补做本地关联。查询不会自动关联。
- 找回已保存的草稿时停在本人预览。查到已上线时不再次切换。Admin 发起的上线回到原后台点「核对结果」。
- `generatedPasswordLost: true` 表示创建时生成过一次性密码。若首次响应丢失，告知本人“已创建，原密码无法找回”，另行确认重设。不得先解除密码保护。
