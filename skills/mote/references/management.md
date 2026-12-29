# 管理已有链接

只改分享设置无需文件或重新发布。使用有管理权限的本人 OAuth 身份。若无可用的管理工具、目标实例未开启或当前身份无权操作，引导本人在对应 Admin 操作。

查询、上线或丢弃已保存的草稿按 [Site 草稿指引](sites.md#已有站点的线上草稿) 核对每条草稿的可用操作。下表用于分享设置。

涉及一键访问时，另按[一键访问链接](access-control.md#一键访问链接)核对独立状态、有效期和权限。常规设置查询不能确认一键链接是否有效。改密、撤销会话或延长作品期限前，说明对现有一键链接的影响。跟随作品的有效链接会随作品续期，独立期限仍受作品期限限制。

## 先核对目标

1. 确认实例、内容类型和发布回执中的 ID。文档用 `id`，Site 用 `siteId`。用户明确指定当前项目时，可按 [Markdown 指引](markdown.md) 或 [Site 指引](sites.md) 读取已验证的本地关联，再核对线上设置。只有自定义别名且缺少可靠目标时，请本人从 Admin 核实。不要打开网页反查 ID，不接受预览地址或部署 ID。
2. 先读设置，核对 `kind`、`id`、当前地址、别名、`state`、`expired`、`access` 与 `actions`。如果用户提到的别名与实际状态不符，先停下核实。读设置和检查名称不写入。
3. 仅执行明确要求且当前允许的动作。每次 MCP 写入在 `arguments` 内带上最近一次读取或成功写入返回的 `revision`。非交互 CLI 写入在表中命令后加 `--if-revision <n> --yes --json`，用该修订号替换 `<n>`。不能拿 Site 的内容 `version` 代替或自行递增。

## 工具对照

`<目标>` 代表 `document "$DOC_ID"` 或 `site "$SITE_ID"`。通用 MCP 工具传 `kind`（`document` 或 `site`）和 `id`，站点的 `id` 填 `siteId` 的值。三个子域名工具直接传 `siteId`。表中省略写入所需的修订号和确认参数。

| 操作                   | `actions` 中的对应权限                                          | MCP 工具与附加参数                                   | CLI                                                  |
| ---------------------- | --------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------- |
| 读设置                 | 无需动作权限                                                    | `get_publication_settings`                           | `mote access show <目标> --json`                     |
| 检查可用性，不占名     | `check-subdomain`                                               | `check_site_subdomain`，`subdomain`                  | `mote site subdomain check "$SITE_ID" weekly --json` |
| 绑定或改名             | `set-subdomain`                                                 | `set_site_subdomain`，`subdomain`                    | `mote site subdomain set "$SITE_ID" weekly`          |
| 解除别名               | `remove-subdomain`                                              | `remove_site_subdomain`                              | `mote site subdomain remove "$SITE_ID"`              |
| 设密或改密             | `lock`（待设密）、`generate`（生成）、`password`（仅 CLI 自选） | `set_publication_password`，`passwordMode`           | 本人交互执行 `mote access password set <目标>`       |
| 取消密码               | `remove-password`                                               | `remove_publication_password`                        | `mote access password remove <目标>`                 |
| 撤销读者会话，保留密码 | `revoke`                                                        | `revoke_publication_sessions`                        | `mote access sessions revoke <目标>`                 |
| 设置期限               | `expiry`                                                        | `set_publication_expiry`，`expiresIn` 或 `expiresAt` | `mote access expiry set <目标> --expires-in 7d`      |
| 清除期限               | `clear-expiry`                                                  | `clear_publication_expiry`                           | `mote access expiry clear <目标>`                    |

MCP 的 `actions` 不列出 CLI 私下输入密码的 `password`。不能用 `expiry` 代替 `clear-expiry`，也不能用 `generate` 代替 `lock`。密码和期限的选择参见[访问限制](access-control.md)。

例如已确认要把原站更名为 `report`，读设置返回 `revision: 12` 且允许 `set-subdomain`。以下为一次 `tools/call` 的 `params`，替换示例 ID 和修订号。

```json
{
  "name": "set_site_subdomain",
  "arguments": { "siteId": "<siteId>", "subdomain": "report", "revision": 12 }
}
```

## 多步操作

- 先加保护，再改名或续期。改名一次提交，不能先解绑。改名或解绑后旧别名失效，原始地址保留。去掉密码、续期或清除期限可能重新开放阅读。意图不清时先确认。
- 每步核对 `changed`、最新设置和下一步权限。`changed: false` 表示未变更。例如改名后返回修订号 13，后续续期使用 13。若改名未发生变化，沿用回执中的原修订号。设置变化与内容上传独立生效，不能承诺一起成功或失败。
- 发生冲突、断线或结果不明时立即停止，只重新查询。分别报告已完成、待核对和未执行的操作。不得自动重试、回滚或换入口重发。读到 `password` 模式也不能证明一次超时的密码重设已生效。
