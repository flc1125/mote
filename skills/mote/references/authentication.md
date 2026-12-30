# 工具、实例与登录

## 先检查能力

- CLI 先用 `mote --version`、`mote --help` 核对版本和命令。0.9.0 起支持 Site 和本地 MCP，0.9.1 起支持创建时指定别名、密码与有效期。0.10.0 起支持 Site 离线检查与项目关联、已有链接管理、私有草稿和发布结果恢复。0.11.0 起支持 Markdown 关联、历史查询、同址更新和回滚。按需查 `mote doc --help`、`mote site --help`、`mote access --help` 和 `mote operation --help`。
- 更新 Skill 不会升级客户端。旧版缺少命令时，全局安装的用户可用 `npm install -g mote-cli@latest` 升级。沿用原实例和账号，核对所需能力后再继续。仅更新客户端不会让旧的未追踪上传获得操作编号。
- 已连接 MCP 时用 `tools/list` 查看实际工具和输入字段。本地 MCP 的启动命令为 `mote`，参数为 `["mcp"]`。`mote mcp` 等待 stdio 请求，不能拿来直接上传。升级后重启本地 MCP 并刷新工具列表。
- 远程 MCP 接收 Markdown 或 HTML 文本，不读本地路径。只有实例支持 Site 时才会提供 `publish_html`。本地 MCP 注册了工具也不代表目标实例已启用或身份有权使用。
- 版本管理要求本人 OAuth。先确认 `list_document_versions` 可用。只有列表中的 `actions` 允许对应操作、工具声明所需字段且支持 `get_publication_operation` 时才用 MCP 更新或回滚。只读实例能查历史，不能据此认定可以写入。
- 旧版仍可发普通 Markdown。缺少必需能力时，在尚未提交且身份与实例一致的前提下，选具备相应能力的入口或说明如何升级。管理已有链接需要本人 OAuth、实例授权和对应管理工具，缺失时使用 Admin。

## 登录边界

CLI 与本地 MCP 共用配置和登录。远程 MCP 在客户端单独授权。保留指定的自托管实例。CLI 依次采用 `--api`、`MOTE_API_URL`、用户配置、记住的登录实例和默认值。只核对有效实例和模式，不打印环境变量、完整配置或密钥。

- `mote auth status --offline --json` 只能核对本地记录。需要在线验证登录时用 `mote auth status`。仅在用户授权协助登录时发起浏览器授权。自托管使用 `mote login --api "$API_ORIGIN"`，传实例 origin，不能带 API 路径。
- 遇到 `no publish token configured` 时先确认目标实例的鉴权模式。静态模式需要管理员配置发布 token。Access 实例使用 OAuth 登录或显式机器模式。不要读取其他客户端的凭据、改用旧 token 或把 Cloudflare 管理 token 当成发布密钥。
- 机器模式要求显式 `MOTE_AUTH_MODE=service`，以及目标匹配的 `MOTE_SERVICE_API_URL`、`MOTE_SERVICE_CLIENT_ID`、`MOTE_SERVICE_CLIENT_SECRET`。缺少或无效就停止，不能借用本人登录态顶替。静态凭据和机器凭据只用于发布，不能管理已有链接。
