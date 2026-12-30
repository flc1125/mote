# Mote CLI 参考

[English](../cli.md)

使用 `mote` 发布 Markdown 文档或[静态站点](#静态站点)并获取网址。同一个 npm 包也包含[本地 MCP 服务](../mcp.md#local-mcp-stdio)。

OAuth/service 鉴权需要启用 Access 的部署。配置、凭据安全存储与模式选择见[鉴权指南](authentication.md)，各版本升级说明见 [Changelog（英文）](../../CHANGELOG.md)。

```bash
mote <markdown-file>
# equivalent to
mote publish <markdown-file>
```

## 安装

npm 包需要 Node.js 20.19.0 或更新版本。

```bash
npm install -g mote-cli
```

**从源码安装**（推荐开发环境：Node.js 26 与根 `package.json` 固定的 pnpm 版本）：

```bash
git clone https://github.com/flc1125/mote.git
cd mote
pnpm install --frozen-lockfile
pnpm --filter @mote/cli build
cd apps/cli && npm install -g .
```

验证：

```bash
mote --help
```

## 本地 MCP 服务

先在终端运行 `mote login`。在 MCP 客户端里将命令设为 `mote`，参数设为 `["mcp"]`。服务通过 stdio 通信，复用 CLI 的配置和登录凭据。需要覆盖配置时，在客户端设置环境变量。运行 `mote mcp --help` 查看用法。发布名为 `mcp` 的目录时，请使用 `mote ./mcp` 或 `mote publish mcp`。

## 配置

选择顺序如下，优先级从高到低：

```text
登录 API URL：--api > 内置默认值（https://mote.pub）
其他命令 API URL：命令行参数 > 环境变量 > 配置文件 > 已记住的实例 > 默认值
其他配置：命令行参数 > 环境变量 > 配置文件 > 默认值
```

`mote login` 与 `mote auth login` 选择登录目标时，会忽略 `MOTE_API_URL`、配置 `apiUrl` 和已记住的实例。登录自托管实例时使用 `--api`。登录成功后会记住目标供后续命令使用；发布时，环境变量和配置覆盖项仍有更高优先级。如果这些覆盖项选择了不同的发布实例，登录会给出提示。

| 配置项         | 命令行参数           | 环境变量                     | 配置文件键                  | 默认值                                          |
| -------------- | -------------------- | ---------------------------- | --------------------------- | ----------------------------------------------- |
| API URL        | `--api <url>`        | `MOTE_API_URL`               | `apiUrl`                    | `https://mote.pub`                              |
| Token          | `--token <token>`    | `MOTE_TOKEN`                 | `token`                     | —                                               |
| 鉴权模式       | `--auth-mode <mode>` | `MOTE_AUTH_MODE`             | `authMode`                  | 已有 OAuth 配置记录时使用 OAuth，否则为 `token` |
| Service 目标   | —                    | `MOTE_SERVICE_API_URL`       | `serviceToken.apiUrl`       | —                                               |
| Service ID     | —                    | `MOTE_SERVICE_CLIENT_ID`     | `serviceToken.clientId`     | —                                               |
| Service secret | —                    | `MOTE_SERVICE_CLIENT_SECRET` | `serviceToken.clientSecret` | —                                               |

配置文件位于 `$XDG_CONFIG_HOME/mote/config.json`，通常为 `~/.config/mote/config.json`。以下示例用于自有 token 模式实例，请替换主机名；生产 `mote.pub` 要求 Access 鉴权：

```json
{
  "apiUrl": "https://mote.example.com",
  "authMode": "token",
  "token": "your-token"
}
```

建议权限为 `chmod 600 ~/.config/mote/config.json`。token 不会写入日志、stdout 或错误信息。

API 地址使用**源地址（origin）**，例如 `https://mote.example.com`，不带端点路径。
客户端模式为 `token`、`oauth` 和 `service`。仅服务端使用的 `cloudflare-access` 在此无效。

显式指定的模式优先。未指定时，已有 OAuth 配置会选择 OAuth，即使已经退出，也不会回退到旧 token。
定义任意 service 环境变量后，全部三个 service 配置项都从环境变量读取，替换文件中的 service 配置。
缺失的环境变量值不会从文件补齐。详见[配置选择规则](authentication.md#配置选择规则)。

## 鉴权命令

```bash
mote login --api https://mote.example.com --auth-mode oauth
mote auth status --api https://mote.example.com --json
mote auth status --api https://mote.example.com --offline --json
mote auth logout --api https://mote.example.com --json
```

`mote login` 是 `mote auth login` 的别名。保存凭据后，登录将 API 源地址记入 `auth/default-api.json`。
之后可以运行不带 `--api` 的 `mote README.md`，除非环境变量或配置选择了其他实例。
显式指定的鉴权模式仍生效。单次发布使用 `--api` 不会修改已保存的默认值。

### 登录步骤

登录要求交互式终端，并拒绝 `--json`。它显示完整授权 URL 后等待操作，不自动打开浏览器。

1. 按 `o` 打开链接，或按 `c` 复制。按 `Ctrl+C` 取消。
2. 如果打开或复制失败，在运行 CLI 的同一台电脑上手动打开显示的链接。
3. 完成浏览器授权。保持命令运行，直到终端确认凭据已保存。

授权通过本地回调返回 CLI，因此浏览器必须在同一台电脑上运行。

```text
Mote · Sign in

Instance  https://mote.example.com

Open this link to authorize:
<full authorization URL>

[o] Open browser   [c] Copy link   [Ctrl+C] Cancel

Waiting for authorization…
```

终端依次报告浏览器或剪贴板操作、验证和凭据存储，最后输出成功或错误。

### 终端要求

`--no-browser` 选择无快捷键的手动链接模式。输出被重定向或 `TERM=dumb` 时，也使用手动模式。
所有模式都要求 stdin 为 TTY，即交互式终端输入。

输出被重定向、`TERM=dumb` 或设置 `NO_COLOR` 时禁用颜色。
即使终端很窄，URL 也不会被截断或手动换行。
状态查询和退出可用 `--json` 输出机器可读结果；登录不支持此选项。

### 凭据与状态

`--client-id <public-id>` 复用已有注册；用 `--callback-port <port>` 保持注册时的确切回调端口。在已验证的 macOS 环境中，默认使用 Keychain；`--credential-store file` 显式选择私有明文文件，不会自动回退。详见[凭据存储与刷新](authentication.md#凭据存储与刷新)。

在线状态查询会验证身份，也可能刷新凭据。离线查询只报告未经验证的缓存状态（`authenticated: null`）。
便于人阅读的状态使用带标签的字段。状态 JSON 包含模式、来源、已知有效期、存储和身份，不含 token。

退出会移除所选目标的本地 OAuth 凭据，保留默认实例和 OAuth 选择标记。
退出 JSON 包含 `loggedOut: true` 和 `remoteRevoked: false`。
退出不改变静态/service 凭据或 Codex 凭据，也不撤销远程授权。

## 参数

以下参数用于发布。登录、状态查询和退出的专用参数见[鉴权命令](#鉴权命令)。

| 参数                 | 说明                                                   |
| -------------------- | ------------------------------------------------------ |
| `--json`             | stdout 只输出一份发布回执 JSON                         |
| `--token`            | 发布 token，覆盖 `MOTE_TOKEN`                          |
| `--auth-mode`        | 选择 `token`、`oauth` 或 `service`，不隐式回退         |
| `--api`              | API 基础地址，覆盖 `MOTE_API_URL`                      |
| `--link`             | 新建 Markdown 并[关联本地文件](#markdown-版本管理)     |
| `--share-link`       | 为新建的设密作品签发[一键访问链接](#一键访问链接)      |
| `--update`           | 在原链接更新当前文件关联的 Markdown                    |
| `--document <id>`    | 按已核实的文档 ID 更新一次，保留本地关联               |
| `--subdomain <name>` | 为新站点申请子域名前缀，与 `--site` 互斥               |
| `--site <site-id>`   | 将 HTML 文件或目录发布到已有站点                       |
| `--no-assets`        | 跳过本地图片上传，保留原始 Markdown 引用               |
| `--verbose`          | 即使 stderr 被重定向也显示进度；与 `--json` 同用时忽略 |
| `-h, --help`         | 显示帮助                                               |
| `-v, --version`      | 显示版本                                               |

终端中的可读输出如下。进度与摘要写入 stderr，最终结果写入 stdout：

```text
Scanning README.md…

Markdown  47.1 KB
Assets    3
Total     1.8 MB

Publishing…
Published:
https://mote.example.com/7Vk3mQ9x2NFaP4Ls
```

摘要在扫描与校验完成后、上传开始前显示。终端目前将二进制大小标为 KB/MB，本参考文档使用 KiB/MiB 明确字节值。

- `Assets` 按内容去重后计算本地图片数量，不含远程图片。
- `Total` 为 Markdown 与这些图片的字节数之和，不含 multipart 和 manifest 开销。
- `--no-assets` 显示 `0 (skipped)`，总量只计 Markdown。

stderr 不是终端时默认隐藏进度，可用 `--verbose` 将其写入日志。仅重定向 stdout 不会隐藏终端 stderr 上的进度。`--json` 抑制所有进度，即使同时使用 `--verbose`。扫描失败会输出错误，不显示内容摘要；上传失败不会输出 `Published`。

以下为未设置访问限制且未追踪的 Markdown 发布回执（`--json`）。

```json
{ "id": "7Vk3mQ9x2NFaP4Ls", "url": "https://mote.example.com/7Vk3mQ9x2NFaP4Ls" }
```

脚本用法：

```bash
URL=$(mote report.md --json | jq -r .url)
```

## 访问密码与分享有效期

先检查 `mote --help` 和[实例开关](deployment.md#访问权限上线)。新建 Markdown、单个 HTML 或目录站点均可使用以下参数。默认凭链接访问，长期有效。

```sh
mote report.md --password --expires-in 7d
mote ./dist --subdomain weekly --lock-until-set --json
mote report.html --expires-at 2030-01-15T18:00:00+08:00
```

- 密码方式四选一。`--password` 隐藏输入并要求确认两次。自动化可用 `--password-stdin` 从受控来源读取一行。密码不能全为空白，最多 256 个 UTF-8 字节，禁止换行。请勿把密码放进命令行参数或网址。
- `--generate-password` 在交互终端仅显示一次随机密码，不接受输出重定向或 `--json`。`--lock-until-set` 先上传并阻断所有读取，等本人在后台设密或明确允许凭链接访问。
- `--expires-in` 接受正整数加 `m`、`h` 或 `d`，从发布成功起计算。`--expires-at` 要求带时区的时间。两者互斥，可以单独使用或配合密码。回执的 `access.expiresAt` 为 UTC 时间或 null。浏览器记住验证结果最多 24 小时，分享先到期就提前失效。
- 已发布的链接可用[管理命令](#管理已有链接)或在后台设密、改密、撤销全部会话和续期。到期保留文件及原链接。站点原始地址、自定义地址、各版本预览和静态资源共用相同的权限。`--site` 更新保留权限，不能带上述创建参数。

若实例未启用此功能或返回结果不明确，先在后台核对。不要删除限制参数后重试。

## 一键访问链接

**持有完整链接的人都能直接阅读当前正式内容，也能转发和重复使用。** 复制时要包括 `#` 后的凭证。解锁后地址栏只保留正常网址，换一个没有会话的浏览器打开该网址仍需密码。需要分渠道告知密码时，省略 `--share-link`，只分享原地址。

先在 `mote --help` 中确认有 `--share-link`，再用本人 OAuth 登录。实例必须启用 HTTPS、一键链接和[发布结果查询](#发布结果查询)。CLI 上传前会核对支持情况。以下两条命令分别新建一份作品。

```sh
mote ./dist --generate-password --share-link --expires-in 7d
mote report.md --link --password --share-link --share-link-expires-in 24h
```

第一条的一键链接随站点在七天后到期。第二条的文档长期有效，一键链接单独有效 24 小时。`--link` 只记住 Markdown 本地关联。也可以用 `--share-link-expires-at` 指定带时区的绝对时间。两种链接期限参数互斥，不能晚于作品截止时间。作品和链接都未设限时，一键链接长期有效，直到撤销或保护策略失效。

新建时 `--share-link` 只能搭配 `--password` 或 `--generate-password`。签发时仅在交互终端显示一次完整链接，管道、重定向或 `--json` 都会在发送请求前被拒绝。一键链接只授权当前正式版本和对应资源，更新、回滚、上线草稿和变更别名后继续有效，不能访问历史预览或草稿。

### 管理一键链接

已设密的作品无需重新发布。按需选择下面一条命令，每条都可以用 `document "$DOC_ID"` 或 `site "$SITE_ID"`。

```sh
mote access share-link show site "$SITE_ID" --json
mote access share-link create document "$DOC_ID" --expires-in 24h
mote access share-link rotate site "$SITE_ID"
mote access share-link revoke site "$SITE_ID"
```

- `show` 只读查询状态、期限、签发时间、修订号和可用操作，不能取回凭证。每份作品最多一条有效链接。
- `create` 和 `rotate` 需要在交互终端确认。此处 `--expires-in` 或 `--expires-at` 只控制链接期限。重新生成会使原链接及其会话失效，未指定新期限时保留原绝对截止时刻或继续跟随作品。
- 链接泄露时选 `revoke`，使链接和相应会话失效，保留密码及其独立会话。自动化先用 `show` 核对修订号，再加 `--if-revision "$REVISION" --yes --json` 撤销。单独撤销全部读者会话后，有效的一键链接仍可再次打开。
- 改密、移除密码、停用或作品到期后，旧链接永久失效。在作品到期前续期可能同时延长跟随作品的一键链接。

上传中断时先查原操作，再用 `show` 核对。两种查询都不能找回密码或链接。重新生成时若响应丢失，不能仅凭当前状态有效就判断轮换成功。确认需要替换丢失的链接后再办理。如果还需要重设密码，先改密再签发。

## 管理已有链接

在[启用本人管理](deployment.md#本人管理接口)的实例上，用本人 OAuth 登录。通过 `mote access --help` 和 `mote site --help` 核对支持情况。管理已有链接需要 `mote-cli` 0.10.0 或更新版本。0.9.1 仅支持在新建时设置子域名、密码和有效期。文档使用发布回执的 `id`，站点用 `siteId`，遗失 ID 时在后台查询。更改分享设置无需源文件，也不会创建新版本。

```sh
mote access show site "$SITE_ID" --json
mote site subdomain check "$SITE_ID" weekly
mote site subdomain set "$SITE_ID" weekly
mote site subdomain remove "$SITE_ID"
```

`check` 只检查名称，不会占用。`set` 一次完成绑定或更名。更换或移除后旧别名停止访问，名称留给原站点。原始地址和内容版本保持不变。

按需选择下面一条命令，每条都可以使用 `document "$DOC_ID"` 或 `site "$SITE_ID"`。

```sh
mote access show document "$DOC_ID"
mote access password set document "$DOC_ID"
mote access password set site "$SITE_ID" --generate-password
mote access password set document "$DOC_ID" --lock-until-set
mote access sessions revoke site "$SITE_ID"
mote access password remove document "$DOC_ID"
mote access expiry set site "$SITE_ID" --expires-in 7d
mote access expiry set document "$DOC_ID" --expires-at 2030-01-15T18:00:00+08:00
mote access expiry clear site "$SITE_ID"
```

- 设置或重设密码时默认隐藏输入两次，自动化可用 `--password-stdin` 从受控来源读取一行。生成密码只在交互终端显示一次，不接受重定向或 `--json`。待设密时无法阅读，已有密码不能改为待设密。
- 改密会撤销旧读者会话。单独撤销会话保留原密码。移除密码后，已启用且未过期的内容可以凭链接访问。
- 相对期限从服务端保存时起算。若要在原有未来期限上延长七天，算出新的截止时间并用 `--expires-at` 提交。续期或清除期限可能重新开放访问。结合 `state`、`expired` 和 `access.mode` 判断是否可读。

交互写入会显示当前设置并要求确认。自动化先用 `show --json` 查询 `revision`。非交互写入（含 `--json` 或 `--password-stdin`）须同时提供修订号和确认参数。以下示例假设刚查到的修订号为 12。

```sh
mote access expiry set site "$SITE_ID" --expires-in 7d --if-revision 12 --yes --json
```

后续修改用上一次成功回执中的实际修订号，`changed` 为假时也一样。发生冲突或结果未知时先停止，重新读取并核对设置，再决定是否继续。生成的密码无法通过查询找回。旧服务端缺少管理能力时用后台操作。发布名为 `access` 或 `site` 的目录可显式写为 `mote ./site`。

## 本地站点检查与项目关联

`mote-cli` 从 0.10.0 起提供以下命令，可用 `mote site --help` 核实。这些命令不登录、不联网、不上传，不改变线上站点。

### 检查待发布的产物

```sh
mote site check ./dist --json
mote site check ./page.html
```

检查对象与实际要上传的对象保持一致。单文件只会打包成 `index.html`，旁边存在的 CSS 也会报缺失。目录按真实打包清单检查，沿用入口、格式、排除项和大小限制。覆盖所有 HTML 和 CSS，包括嵌套页面、`srcset`、内联样式、`url()` 与 `@import`。路径区分大小写。`/help/` 对应 `help/index.html`，`/help` 仅匹配原路径。

| 退出码 | 含义                                                                      |
| ------ | ------------------------------------------------------------------------- |
| 0      | `ok: true`。仍要查看排除文件、外部依赖和无法静态判断的引用警告            |
| 1      | `ok: false`。先解决打包错误、缺页、缺资源、大小写不符或开发机地址等阻塞项 |
| 2      | 参数错误或检查意外中断。核对 `error` 后重新检查                           |

`--json` 只向标准输出写一份报告。查看 `issues` 的级别、代码和包内相对路径。`BUNDLE_INVALID` 可带 `MISSING_ENTRY`、`SIZE_LIMIT` 等原因。打包失败时数量可为 `null`。超过 50,000 条引用或 200 项不同的引用问题时，`CHECK_LIMIT` 会中止检查并报告阻塞。`externalLinks` 与 `externalResources` 分别统计站外链接和外部资源。不访问远程地址，不执行脚本，`coverage.runtime` 始终为 `false`。动态导入、API 和交互另用浏览器验证。产物变化后重新检查，发布时仍会重新打包。

### 让下次会话找回原站

每个项目根关联一个站点。默认使用当前目录，`--project <root>` 指定其他项目根，不向父目录查找。关联命令沿用独立配置的实例，自托管可用 `--api <origin>` 指定本次发布使用的实例。

```sh
# 发布成功并核实回执后，使用回执里的站点 ID
mote site link "$SITE_ID" --directory dist --json
mote site status --json
```

`link` 只保存本地关联。产物目录相对项目根，不允许软链接或上级路径。仅专用静态目录用 `.`。重复关联同一目标返回 `changed: false`。要更换目标，先核实原 ID，再显式执行 `mote site unlink --if-site "$SITE_ID" --json`。解除本地关联不影响线上站点、别名和访问策略。

- `unlinked` 表示没有记录。`unverified` 表示本机当前配置无法确认记录。旧版仅按路径确认的关联、复制或移动的项目、替换原路径的目录以及手改的记录都需要重新核实。请先用原发布回执核对站点 ID 和实例，再执行 `mote site link`。查询状态不会自动确认关联。
- `linked` 时核对 `link.api`、`link.siteId` 与 `link.directory`。`directoryExists: false` 表示产物目录缺失，应先构建。关联不授予权限。Agent 自动找回目标后须通过 `mote access show site "$SITE_ID" --json` 核对线上设置。无法读取时停止自动选择。
- **只有显式执行 `mote ./dist --site "$SITE_ID" --json` 才更新原站。** `mote ./dist` 仍会新建，两条命令都不会自动改写关联。若发布成功但保存关联失败，保留回执，只修复关联。

`.mote/site.json` 仅含 `schemaVersion`、API 地址、站点 ID 和相对目录。Mote 配置目录另存针对项目根的本机确认记录。项目文件按私密信息处理，不要提交。工具会核实 Git 跟踪和忽略状态，仅在新建 `.mote/` 时写入局部 `.gitignore`。记录损坏、实例不符或 Git 规则冲突时停止，核实后再处理。不能用项目文件里的 API 地址自动切换实例。

## 发布结果查询

在[已启用恢复的实例](deployment.md#发布结果查询)上，`mote-cli` 从 0.10.0 起会在写入前保存操作编号，支持新建 Markdown、Site 新建与更新、保存草稿和草稿上线。0.11.0 起，[Markdown 同址更新与回滚](#markdown-版本管理)必须追踪。可用 `mote operation --help` 查看查询命令。自动化可预先保存一个小写 UUID v4，用 `--operation-id "$OPERATION_ID"` 要求本次写入必须可查。每次操作单独分配，保存草稿和上线用不同编号。

断线后停止写入。如果已知编号，可以直接运行第二行。

```sh
mote operation pending --json
mote operation status "$OPERATION_ID" --json
```

使用原登录身份。自托管实例另加 `--api "$API_ORIGIN"`。第一行只读本机所选实例的待核对记录，不登录、不联网。私有配置目录中仅存编号、实例、动作、创建时间及必要的项目和目标摘要。默认按发起时的工作目录记录项目，也可显式传入 `--project <root>`。给 `pending` 加同一选项可精确过滤。若找不到本次记录，去掉筛选条件，查找本地 MCP 未标记项目的记录。查空不能证明发布失败，切勿直接选最近一条。

| 查询退出码 | 含义                                  | 如何处理                                                                  |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------- |
| 0          | `committed` 已提交                    | 核对 `receipt` 和 `current`。原回执已撤回时仅有 `receiptAvailable: false` |
| 1          | `failed` 确定未提交                   | 排除原因，重新确认目标和授权后才能用新编号发起                            |
| 2          | 参数、鉴权或查询失败                  | 保留编号，检查实例、身份及服务状态                                        |
| 3          | `pending` 处理中或 `unknown` 无法确认 | 处理中可稍后再查。无法确认时请本人核对，不能自动重发                      |

例如原回执为第 5 版，当前线上为第 6 版，说明这次发布成功，随后又发生了更新。分享前另行核实当前权限。首次响应中生成的密码无法找回，丢失时由本人单独重设。找回新站后，核对原项目和站点 ID 再按原意补关联。找回草稿后，仍须明确确认才上线。

成功和失败结果自结束起保留 30 天。本机核实后移出待核对列表。使用 `mote operation forget "$OPERATION_ID" --yes` 只移除本机记录，不会取消服务端操作或允许复用编号。编号不能进入 URL、Git 或共享日志。

已知旧实例或能力关闭时，不指定编号的普通发布沿用原流程。终端会提示，成功 JSON 中没有 `operationId`。显式要求追踪、只读模式或探测异常时均停止写入。

## Site 私有草稿

使用已[启用草稿](deployment.md#site-私有草稿)的实例和本人 OAuth 登录。使用 `mote-cli` 0.10.0 或更新版本，通过 `mote site --help` 查看草稿命令。核对站点 ID，检查完整产物、脚本和外部请求。

```sh
mote site check ./dist --json
mote ./dist --site "$SITE_ID" --draft --json
mote site drafts "$SITE_ID" --json
```

保存时上传一份完整快照，读者仍看到 `liveVersion`。本人打开回执中的 Admin `previewUrl` 并确认预览。登录后若丢失定位，从站点详情重新打开。预览最长 15 分钟。也可指定独立 HTML 文件，上线后它会替换整站。仅支持已有正式版且启用的站点。`--draft` 不能与 Markdown、新建、别名或访问选项混用。

列表按版本倒序，每页最多 20 条。将 `nextBefore` 的值传给 `--before` 查看更早的草稿。例如确认第 5 版后，用 `mote site promote "$SITE_ID" --version 5` 上线。若要永久丢弃未上线的第 5 版，用 `mote site discard "$SITE_ID" --version 5`。两者均需确认。非交互执行还要加 `--if-revision <revision> --yes --json`，修订号取已核对的列表值。CLI 在该修订下查找确切的部署 ID，全程不重传文件。

上线保留原网址、别名、密码与截止时间。已到期或待设密的分享仍不可读。正式更新、回滚或其他草稿上线后，旧草稿会过时，即使回到原基准版本也需核对后另存。回执未知时先[按编号查询](#发布结果查询)，未追踪时只读核对草稿列表和 Admin 历史。清理未完成时可在 Admin 续办。

## 静态站点

请连接已启用 Site 发布的管理模式实例。省略 `--site` 会新建随机子域名的站点，初始版本为 1。保存首次发布返回的 `siteId`，下次通过 `--site` 指定它即可保留原链接。

```bash
mote report.html
mote ./dist --site "$SITE_ID" --verbose
```

每次更新会替换整站内容。本次未上传的旧文件在固定地址上返回 404，原版预览仍保留当时的完整内容。限额只计算本次上传。

同一空间内其他已授权的工具也能更新站点。仅凭站点 ID 没有写入权限。目标无效或不可用时直接报错，不会另建站点。Markdown 拒绝 `--site`。如果上传期间有其他变更先提交，API 返回 409。请先核对当前版本，再决定是否重新发布。CLI 不自动重试。

传入单个 `.html` 或 `.htm` 时，CLI 只上传该文件，作为 `index.html`。页面依赖本地样式、脚本或图片时，请发布构建产物目录，根目录必须有 `index.html`。上传保留相对路径，访问 `/guide/` 会读取 `guide/index.html`，缺失路径返回 404。

- 发布前请检查目录。默认情况下持有链接的人可以读取站点文件，页面可执行 JavaScript。CLI 默认跳过隐藏文件、依赖目录、源映射和常见凭据文件名，无法识别文件内容中的秘密。
- 支持 HTML、CSS、JS/MJS、JSON、PNG、JPEG、WebP、GIF、AVIF 和 WOFF/WOFF2。拒绝软链接、SVG 和其他不支持的文件。单文件最大 10 MiB，单次最多 20 MiB、200 个文件，包含入口。内容相同的不同路径分别计算。
- 进度显示文件数、总量和排除项。使用 `--json` 时返回 `siteId`、`url`、`deploymentId`、`version` 和可选的 `customUrl`。仅 Markdown 支持 `--no-assets`。

运行 `pnpm --filter @mote/cli build` 后，可把示例中的 `mote` 换成 `node apps/cli/dist/cli.js` 使用当前源码版本。CLI 和 [MCP 站点工具](../mcp.md#publishing-a-site)可以互用上次返回的 `siteId`。预览 ID 和 `deploymentId` 不能用作更新目标。

### 自定义子域名

先用 `mote --help` 检查是否支持 `--subdomain`，并确认实例[已启用子域名](deployment.md#自定义子域名)。例如，用 `mote ./dist --subdomain weekly --json` 新建周报站点。单个 HTML 文件也适用。优先分享 `customUrl`，原始 `url` 保持不变。下次把首次返回的 `siteId` 设为 `SITE_ID`，执行 `mote ./dist --site "$SITE_ID"`，两个地址一起更新。

- 仅填写 3～63 个 ASCII 字母、数字或连字符，首尾必须是字母或数字。自动转小写。系统主机、`v-`、`xn--` 和随机站点 ID 格式保留。自定义地址容易被猜到，两个地址共用访问权限。
- 发布参数 `--subdomain` 仅在新建时使用。名称冲突不会覆盖已有站点或自动改用随机地址。结果未知时先在后台核对。
- 本人可在后台按名称或地址搜索，在站点详情中检查、绑定、更换或移除唯一别名。旧地址返回 404，仅原站点能重新绑定。永久删除后所有曾用名不再分配。两个主机的浏览器本地存储相互独立，建议站内使用相对链接。

## 资产处理方式

CLI 解析 Markdown 的**抽象语法树（AST）**，收集本地图片引用，包括行内（`![a](./a.png)`）、引用式（`![a][img]`）、快捷引用（`![img]`）以及嵌套在链接中的图片。HTML tokenizer 还收集 `img src`、`img srcset` 和 `source srcset`，包括 `picture` 与 `details` 中的图片。

路径相对于 Markdown 文件所在目录解析，支持 Unicode、空格和百分号编码引用。识别出的 front matter 与数学公式源码不会产生图片引用。详见 [Markdown 图片与 HTML](markdown.md#图片与-html)。

每个引用文件必须存在、是普通文件，且通过**文件头特征字节（Magic Bytes）**检测为支持的 MIME 类型。
图片计算哈希后**按内容去重**：不同名称的同一图片只上传一次，保留每种引用写法。
生成的文档包在上传前检查大小与数量限额。

- 远程 HTTP(S) URL 原样保留，不下载或打包。
- 只读取实际引用的文件，不扫描目录。
- 不支持的格式（如 SVG）会返回明确错误。
- 公开资产 URL 不包含原始文件名。

`--no-assets` 跳过本地图片收集与上传，但不移除或替换图片引用。这些本地图片通常无法供在线读者访问；需要图片时，使用远程 HTTP(S) 图片或上传本地资产。指向其他本地 Markdown 文件的链接不会发布那些文件。

上传限额使用二进制单位：Markdown ≤ 2 MiB、每张图片 ≤ 10 MiB、文档包 ≤ 20 MiB、上传资产最多 50 个。数量按 CLI 去重后计算，远程图片不计入。字节值与服务端错误见[发布协议](../protocol.md#大小与数量限额)。

发布在读取输入文档包前准备鉴权，不会打开浏览器。
Markdown 发布成功时，`--json` 向 stdout 写入一个包含 `id` 和 `url` 的 JSON 对象。设置了访问限制时还会返回 `access`，[已追踪的发布](#发布结果查询)还会返回 `operationId`。
失败时，错误写入 stderr，退出码为 1。不要自动重试结果未知的发布。

## 故障排查

| 错误                              | 原因与处理                                                                      |
| --------------------------------- | ------------------------------------------------------------------------------- |
| `no publish token configured`     | token 模式需配置实例的 token；Access 实例需选择 OAuth 或 service 模式，见下文。 |
| `asset not found: <path>`         | 引用的图片不存在，修正相对路径                                                  |
| `unsupported image type`          | 引用了 SVG 或非图片文件，转换为 png/webp                                        |
| `markdown is … bytes, limit is …` | Markdown 超过 2 MiB，拆分文档                                                   |
| `UNAUTHORIZED`                    | 凭据被拒绝。检查实例和所选鉴权模式，见下文。                                    |
| `publish failed: HTTP 413`        | 请求大小或资产数量超限，见[上传限额](../protocol.md#大小与数量限额)。           |

表格引用的是错误信息前缀，CLI 可能附加更多文字。
`BUNDLE_TOO_LARGE` 等 REST 错误码属于[服务端协议](../protocol.md#错误)，不是 CLI 显示的错误信息。

### 鉴权失败

- **token 模式：**检查实例的 `MOTE_TOKEN`、`--token` 或配置 `token`，不要打印凭据值。
- **OAuth 模式：**运行 `mote auth login --api <your-instance-origin> --auth-mode oauth`，登录同一实例。
- **service 模式：**检查 Client ID、Client Secret、实例源地址是否匹配，以及应用的 Service Auth 策略。

具体鉴权错误的处理方式：

- **Login required / refresh pending：**明确运行 `mote auth login --api <your-instance-origin> --auth-mode oauth` 登录同一 API。不要删除元数据来重新启用旧 token。
- **Service mode requires matching variables：**设置全部三个 service 变量，显式选择 `service`，并匹配 API 源地址。不要把凭据值粘贴到问题报告中。
- **Keyring 或权限错误：**修复系统凭据库，或退出后显式选择私有文件后端；不会静默回退。
- **回调不匹配 / 端口被占用：**复用注册时的确切 URI 与可用固定端口，或注册新客户端。重新发起登录，不复用旧授权码。
- **旧服务端的在线状态查询：**`/api/auth/session` 需要对应服务端实现；查询失败不能证明旧静态 token 发布功能失效。

### 发布结果未知

超时或服务端错误可能发生在提交之后。先[按编号查询](#发布结果查询)。没有编号时保留可信回执、脱敏错误、时间及实例地址，请管理员核对。当前版本不能单独证明某次更新成功。不要自动重发，避免创建重复文档或覆盖他人更新。

共享日志和问题报告中不得包含凭据、操作编号或私密 URL。`mote auth status` 只检查鉴权。

## Markdown 版本管理

使用 `mote-cli` 0.11.0 或更新版本，通过 `mote doc --help` 核对命令。查看线上历史需要[实例已启用文档版本](deployment.md#文档版本上线)并通过本人 OAuth 登录。更新和回滚还要求管理与发布结果恢复均可写。普通 `mote report.md` 始终新建独立链接，即使已有本地关联。

```sh
# 首次创建并记住地址
mote report.md --link

# 之后核对目标和当前版本，修改文件后明确更新
mote doc status report.md
mote doc versions report.md
mote report.md --update

# 查阅历史，确认后切回第 1 版。本地文件不会回退
mote doc versions report.md --json
mote doc rollback report.md --version 1
```

- 已有链接从本人后台或可信回执核对 ID 后执行 `mote doc link report.md "$DOC_ID"`。`mote doc list` 列出本项目的关联。`mote doc unlink report.md --if-document "$DOC_ID"` 仅删除对应本地关联。改名时先解除旧路径，再关联新路径。这些操作均可离线执行。
- 默认以当前目录为根，用 `--project <root>` 另选。项目内一份 `.mote/documents.json` 记录实例和相对文件路径到文档 ID 的映射，可与 `.mote/site.json` 共存。ID 可推导链接，禁止提交到 Git。复制、手改或换机后独立核对目标再重新关联。
- 需要更早的历史时，将上页返回的 `nextBefore` 作为 `--before` 参数，直到 `nextBefore` 为 `null`。
- 只更新一次用 `mote report.md --document "$DOC_ID"`，不改变本地关联。查询和回滚也可用 `--document "$DOC_ID"` 替换文件路径。命令均支持 `--json`。脚本先用 `mote doc versions report.md --json` 核对内容，更新或回滚时带上当时的 `--if-revision "$REVISION" --yes`。发生冲突先核对变更，不能自动套用最新修订号。
- 正文和托管图片一起切换，原读者可在原权限范围内查看新内容。密码、会话和绝对截止时间不变。旧版专属图片在该版本重新生效前无法直接访问。外部图片由来源站管理。本人可在后台预览和删除非当前版本。回滚不生成新版本，下次更新的编号继续递增。
- 已发布但本地关联失败时只补做 `mote doc link`。响应丢失时先[按编号核对结果](#发布结果查询)，不要重复上传。
