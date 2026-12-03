# magpie 洞察插件（Insights）

[English](README.md) | 简体中文

洞察（英文界面为 Insights，npm 包名 `magpie-stats-plugin`）是 magpie 的[页面插件](https://usemagpie.ai/docs/plugins)。magpie 是本地网关，汇总模型订阅与账号，提供给 Claude Code、Codex 等编程 Agent 使用。插件会在 magpie 桌面窗口和 `magpie web` 侧边栏的「插件」下添加「洞察」页面，并在供应商行和 Agent 行的右键菜单中添加「在洞察中查看」菜单项。

## 安装

需要 magpie 0.1.2836 或更高版本。

从 npm 安装（推荐），发布包内已包含构建好的文件：

```sh
magpie plugin add magpie-stats-plugin
```

不能直接从 GitHub 仓库安装（`magpie plugin add github:vika2603/magpie-stats-plugin`），因为 magpie 按仓库提交内容直接加载，构建后的 `dist/` 目录未提交到仓库，且 magpie 不会运行安装脚本。

从本地检出目录安装（仅构建和测试需要 Node.js 22.18 或更高版本）：

```sh
git clone https://github.com/vika2603/magpie-stats-plugin
cd magpie-stats-plugin
npm ci
npm run build
cd ..
magpie plugin add ./magpie-stats-plugin
```

安装后，若插件尚未开启，请在 magpie 的「插件」页面将其开启。开启后，侧边栏的「插件」下会出现「洞察」页面。

## 显示内容

- 总览：所选时间范围内的请求、失败、中断、重试、费用和 token，含趋势与细分。
- 多维分析：自选行维度、列维度和指标的透视表。维度包括网关 Key、模型、供应商、账号、Agent 和时间（天、小时、一天中的小时、星期）。
- 明细与会话：费用最高的会话及其运行所在的项目目录、单条请求的搜索与可展开详情、实时流量（进行中的请求、每条请求的路由决策及跳过的账号），以及 Prompt token 构成（如系统、工具、技能、记忆、文件和结果）。
- 账号与限额：各账号的状态、当前冷却倒计时、所有额度窗口、最近一小时的错误以及消耗预测。
- 失败与重试：失败尝试与调用方侧失败请求的对比、本地拦截、客户端中断以及发生重试的请求。
- AI 助手：对话式助手，调用只读工具查询本地用量记录、实时 trace、magpie 运行日志、本地 Agent 会话目录与内容，以及 magpie 配置。当 magpie 运行在本机且能找到其 CLI 时，助手还可提议白名单内的配置修改（如网关 Key 限额、允许的账号与模型、账号组、路由组和供应商 Fallback）。每项提议显示为一张卡片；点击确认前不会发生任何修改，可一次确认多张卡片，确认后洞察运行本地 `magpie` CLI 应用修改。对话会保存，重启后依然保留。在任意数据视图中打开 AI 浮窗即可共视，将当前页面显示内容的文本快照提供给助手。

在 magpie 中右键点击供应商行或 Agent 行会显示「在洞察中查看」菜单项，点击后打开按该供应商或 Agent 筛选的洞察页面。

每个视图各自保留独立的时间范围和筛选条件。时间范围使用 magpie 语法：预设值 `today`、`7d`、`30d` 和 `all`；最近 N 小时 `last:Nh`；以及日期范围 `a..b`，起止两端可包含时间（例如 `2026-12-02T18:00..2026-12-03`）。

可将表格复制为 Markdown 或 CSV。由于页面沙箱不允许下载文件，洞察会将表格数据复制到剪贴板；如果浏览器阻止访问剪贴板，页面会显示文本框供手动复制。

界面支持英文和简体中文，跟随 magpie 的语言设置。繁体中文回退为简体中文，magpie 的其他语言回退为英文。

## 配置

可在两处修改设置：洞察页面右上角的「设置」按钮（推荐），或 magpie 中的插件选项 JSON（插件 › 已安装 › Insights › 选项）。在「设置」对话框中保存时，配置会以 `0600` 文件权限写入 `~/.config/magpie/magpie-stats-plugin/config.json`，且优先级高于 magpie 中的插件选项。「设置」对话框可测试连接，修改无需重启即可生效。

| 选项      | 默认值 | 说明                                                                                                  |
| --------- | ------ | ----------------------------------------------------------------------------------------------------- |
| `key`     | 空     | 具有管理权限的 magpie 网关 Key（管理 key）。读取网关 Key 限额和账号组（管理接口）时需要。             |
| `url`     | 空     | 另一台电脑上 magpie 的地址。留空表示本机 magpie。                                                     |
| `aiModel` | 空     | AI 助手的默认模型。留空时，洞察从内置优先列表中选择第一个可用模型，否则选择 magpie 提供的第一个模型。 |
| `port`    | `4311` | 插件本地服务的端口（只能在插件选项中设置）。若 `4311` 被占用请修改此项。                              |

为本机 magpie 创建管理 key（magpie 只会打印一次该 key）：

```sh
magpie gateway-key add "insights"
magpie gateway-key admin <id> local
magpie gateway-key models <id> none
```

`models none` 禁止该 key 调用模型。对于本机 magpie，洞察调用用量接口时不带 key，仅向管理接口发送 `key`。

读取另一台电脑上的 magpie（已设置 `url`）时，洞察会向所有接口发送 `key`。该 key 的管理权限范围必须为 `any`，且不能受模型、账号或预算限制；受限的 key 只能看到自身的请求。

## 工作原理

magpie 在无法访问网络的沙箱 iframe 中运行插件页面。洞察把所在的 iframe 导航到插件的本地服务 `127.0.0.1:<port>`，该服务由 magpie 的插件宿主作为子进程启动。从另一台电脑打开 `magpie web` 时，magpie 会在自身地址下转发该服务。

由于 magpie 的 API 每次查询只能按一个维度拆分用量，本地服务会保存最近 92 天 magpie 逐条请求记录的本地副本。首次启动时，服务按天读取这 92 天的数据，页面同时显示进度；早于 92 天的用量不包含在内。此后，服务每 20 秒读取最近一小时的数据，每 10 分钟重新读取今天和昨天的数据。服务将副本按列存储并用 gzip 压缩，在 macOS 上存放在 `~/Library/Caches/magpie-stats-plugin/`，在其他系统上存放在 `$XDG_CACHE_HOME/magpie-stats-plugin/`（默认 `~/.cache/magpie-stats-plugin/`），位于 magpie 可能会同步的 `~/.config/magpie` 之外。写入磁盘前，服务会遮盖错误消息中形似 key 的片段。删除该副本会让下次启动重新读取全部 92 天的数据。

请求数可能与 magpie 略有差异：本地副本中的每条记录代表一次尝试，因此 magpie 换用其他账号重试过的请求会按每次尝试分别计数。当启用的筛选条件均在 magpie 请求接口支持的范围内（网关 Key、模型、供应商、账号、Agent）时，「总览」直接采用 magpie 请求接口返回的请求、失败、中断和重试计数。费用和 token 与 magpie 一致。

## 隐私

洞察从 magpie 网关 API 读取 `/v1/magpie/usage/requests`、`/v1/magpie/quotas`、`/v1/magpie/quotas/history`、`/v1/magpie/accounts`、`/v1/magpie/trace` 和 `/v1/models`；配置了管理 key 时，还会读取 `/v1/magpie/admin/gateway-keys` 和 `/v1/magpie/admin/account-groups`。

洞察仅调用本地 `magpie` CLI 白名单内的子命令读取和修改 magpie 配置；插件不会编辑 `~/.config/magpie` 下的文件。

AI 助手仅在你发送消息时运行。它调用 magpie 的 `/v1/chat/completions` 接口将对话发送给所选模型，由 magpie 路由至提供该模型的供应商。对话中包含模型所请求工具的返回结果：用量数据、配置、日志行，以及模型读取本地 Agent 会话时返回的内容。

除 magpie（本机实例或 `url` 配置的实例）外，插件不连接任何其他服务器。

## 服务安全

- 本地服务仅监听 `127.0.0.1`，且仅响应 `Host` 为 `127.0.0.1:<port>` 或 `localhost:<port>` 的请求。
- 服务仅接受来自 magpie 沙箱页面（origin 为 `null`）或服务自身地址的跨域请求，拒绝来自其他网站的请求。
- 数据和操作接口要求携带每次启动时生成的随机 token，该 token 仅交给服务自身渲染的页面。
- AI 提议的配置修改须经用户确认后才会执行。

## 故障排查

| 现象                                 | 原因                                                | 解决方法                                                                                                                                |
| ------------------------------------ | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 页面提示「洞察服务没有响应」         | 插件宿主未启动该服务，或已有其他程序占用该端口      | 运行 `lsof -nP -iTCP:4311 -sTCP:LISTEN` 查看占用端口的程序；在 magpie 的「插件」页面将插件关闭再重新开启，或在插件选项中设置其他 `port` |
| 网关 Key 限额提示需要 key 或加载失败 | 未配置管理 key，或该 key 已失去管理权限             | 按「配置」一节的方法创建管理 key，并填入「设置」                                                                                        |
| 网关 Key 列表只显示一个 key 的数据   | 连接远程 magpie 所用的 key 带有模型、账号或预算限制 | 改用管理权限范围为 `any` 且无限制的 key                                                                                                 |
| 页面显示「读取 magpie 用量失败」     | 无法连接 magpie 网关，或 `url` 填写有误             | 检查 magpie 是否正在运行且 `url` 是否可达；服务每 20 秒重试一次                                                                         |

## 开发

仓库目录结构：

- `src/ui/`：页面（React 与 TypeScript）。
- `src/server/`：本地服务（入口为 `main.ts`）。
- `src/plugin/`：magpie 插件宿主加载的入口。
- `src/shared/`：两端共享的常量、类型与翻译。
- `page/`：magpie 首先显示的启动页。
- `tests/`：单元测试与浏览器端到端测试套件。

命令（Node.js 22.18 或更高版本）：

- `npm ci`
- `npm run dev`：文件改动时重新构建。
- `npm run build`：使用 esbuild 构建 `dist/`。
- `npm run check`：运行 Biome（代码检查与格式化）、TypeScript 类型检查、构建和单元测试。
- `npm run test:e2e`：在本地无头 Chrome 中运行端到端测试套件（若 Chrome 不在标准位置，请设置 `CHROME_PATH`）。

magpie 加载 `dist/index.mjs`，后者启动 `dist/server.mjs`；修改 `src/` 后需运行 `npm run build`。按路径添加插件目录时，只要该目录内的文件发生变动，magpie 就会重启插件宿主。

界面文案以中文原文作为键传入 `src/shared/i18n.ts` 的 `t()`，英文翻译存放在 `src/shared/i18n-en.ts`。当字符串缺少英文翻译或词典存在未使用的条目时，`tests/i18n.test.mjs` 会失败。

创建发布版本时，推送与 `package.json` 中版本号一致的 `vX.Y.Z` 标签。CI 会运行检查，将打包好的 tarball 附加到 GitHub Release，并在配置了 `NPM_TOKEN` 密钥时发布到 npm。

## 限制

- 不显示早于 92 天的历史数据。
- 导出仅支持复制（插件沙箱内无法下载文件）。
- 界面语言为英文和简体中文。
- AI 助手修改配置的功能仅在 magpie 运行于本机且能找到其 CLI 时可用；配置了远程 `url` 时，助手为只读模式，改为给出 `magpie ...` 命令建议。

## 许可证

MIT。详见 [LICENSE](LICENSE)。
