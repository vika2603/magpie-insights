# magpie 洞察插件（Insights）

[English](README.md) | 简体中文

<p align="center"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/hero-zh.webp" alt="magpie 洞察：总览、等待确认的 AI 修改和手机布局" width="100%"></p>

洞察（英文界面为 Insights）是 [magpie](https://usemagpie.ai) 的页面插件。magpie 是本地网关，汇总模型订阅与账号，提供给 Claude Code、Codex 等编程 Agent 使用。洞察能检测账号实际用哪个型号回答，并告诉你请求、token 和费用花在了哪里，哪些账号快到额度上限，哪些请求失败了、原因是什么；AI 助手可以回答关于这些数据的问题。页面位于 magpie 侧边栏的「插件」下，桌面窗口和 `magpie web` 中都有。

## 安装

需要 magpie 0.1.2836 或更高版本。

**[在 magpie 中打开洞察](https://usemagpie.ai/p/magpie-insights)**，点击「安装」；也可以运行命令：

```sh
magpie plugin add magpie-insights
```

如果插件未开启，在 magpie 的「插件」页面中开启。

## 功能

- **指纹检测**：检测账号回答时用的是不是你选的型号，还是换成了别的。可以同时测多个型号和多个账号，也可以只测指定账号；结果按账号和型号列成表，直接标出哪些不符、最像哪个型号。GPT 和 Claude 型号通过 Codex 和 Claude Code 本身提问，其他型号走 magpie 接口。推理强度和检测次数可选。可以设置定时检测，账号变得不符时发出告警。检测方有两个：Dubias 和已知型号的参考库比较，单词对照和你信得过的账号比较。结果是统计判断，不是证据。
- **总览**：先列出现在需要你处理的事和上次打开以来发生的事，再在一页内汇总今天的用量、钱花在哪、花费为什么变了，以及会话、账号和失败。实际回答的模型与请求的不同时，也会在这里提示。**我的成绩单**像音乐 App 的年度总结，把你的记录做成一组可以分享的图片：解锁的称号、主打项目、单曲循环的会话、最晚的一夜、模型排行、开工日历、成就墙。指着柱子或日期能看到具体数字，播放时有配乐。也可以只看某个 Key，做一份送给朋友或同事。背景可以换配色、用自己的图片，或让 AI 画一张；文案可以在本机离线生成，也可以选个口吻让 AI 写。图上没有账号，项目名、会话标题和金额都可以不显示。
- **用量**：最长 366 天内任意时间范围的请求、token、费用和失败，与上一周期以及平时同样的小时或日子对比，并预测本月花费到月底的金额。按会话或子 Agent 拆分时显示名称，子 Agent 还会列出所属会话。还会算出缓存没用上多花了多少钱，按原因给出处理办法和损失最多的会话。
- **多维分析**：任选两个维度的透视表，维度包括网关 Key、模型、供应商、账号、Agent、项目目录、天和小时。每一行可以按更多维度逐层展开，例如供应商 › 账号 › 模型；不按列拆分时，可以并排显示多个指标，例如费用、失败率和缓存命中。表格上方有一句话，说明数字比上一周期升降的主要来源，例如某个项目目录里的某个模型；点击它即可筛选到这部分，继续往下查。
- **明细与会话**：全部会话及其对话、每个提问和每个子 Agent 的费用（包括未经网关的会话），会话中每条请求新增的内容、模型的回答和选择该账号的原因（可用于调试 Agent），你在所有会话里向 Claude Code 和 Codex 提过的问题按费用排行，单条请求，以及实时流量和每条请求的路由决策。打开的会话会随 Agent 的进行自动更新。
- **账号与限额**：每个账号的额度窗口、重置时间和冷却，并预测额度何时用完；按供应商说明账号够不够用、能不能少一个，以及最近的回答情况。
- **失败与重试**：按原因归类的失败，每类都标明是否需要你处理。
- **自动分析**（默认关闭）：AI 自动判断新出现的错误和事件，在总览中说明是不是问题、发生了什么、怎么处理；标为已解决的事项不再显示，再次发生时会重新列出。
- **AI 助手**：用自然语言提问。它读取用量、日志、会话和配置，也能运行 `magpie` 的只读命令；在设置中开启（`webTools`）后还能搜索网页。`magpie` 能做的它也能替你做，例如创建网关 Key、添加供应商、登录账号：每项修改先显示一张卡片，经你确认后才执行，密钥不会发给模型。在任意数据视图中按 Cmd+K（Ctrl+K）可打开浮动窗口，助手能看到当前视图显示的内容。

在 magpie 中右键点击供应商或 Agent，可打开按其筛选的洞察页面。界面跟随 magpie 的语言设置，支持英文和简体中文。

## 截图

<table>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/overview-zh.webp" alt="总览"><br><b>总览</b></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/usage-zh.webp" alt="用量"><br><b>用量</b></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/analysis-zh.webp" alt="多维分析"><br><b>多维分析</b></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/requests-zh.webp" alt="明细与会话"><br><b>明细与会话</b></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/accounts-zh.webp" alt="账号与限额"><br><b>账号与限额</b></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/ai-zh.webp" alt="AI 助手"><br><b>AI 助手</b></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/overview-dark-zh.webp" alt="深色主题"><br><b>深色主题</b></td><td width="50%" valign="top" align="center"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/phone-zh.webp" width="200" alt="手机上"><br><b>手机上</b></td></tr>
</table>

## 设置

点击页面右上角的「设置」按钮，或在 magpie 中编辑插件选项（插件 › 已安装 › Insights › 选项）。

| 选项               | 默认值  | 说明                                                                          |
| ------------------ | ------- | ----------------------------------------------------------------------------- |
| `key`              | 空      | 具有管理权限的 magpie 网关 Key（管理 key），读取网关 Key 限额和账号组时需要。 |
| `url`              | 空      | 另一台电脑上 magpie 的地址。留空表示本机 magpie。                             |
| `aiModel`          | 空      | AI 助手的默认模型。留空时由洞察选择。                                         |
| `showConversation` | `true`  | 你和助手能否读取会话的对话；为 `false` 时只能看到会话的请求。                 |
| `autoCompact`      | `true`  | AI 对话接近模型窗口上限时是否压缩为摘要；为 `false` 时丢弃最早的轮次。        |
| `webTools`         | `false` | 是否允许 AI 助手搜索网页和读取网页。                                          |
| `review`           | `false` | AI 是否自动分析新出现的错误和事件，并在总览中说明怎么处理。                   |
| `reviewModel`      |         | 自动分析使用的模型；留空时与 AI 助手相同。                                    |
| `port`             | `4311`  | 插件本地服务的端口（只能在插件选项中设置）。                                  |

为本机 magpie 创建管理 key（magpie 只会打印一次该 key）：

```sh
magpie gateway-key add "insights"
magpie gateway-key admin <id> local
magpie gateway-key models <id> none
```

未配置管理 key 时，助手通过本机的 `magpie` 命令执行修改。连接另一台电脑上的 magpie 时，key 的管理权限范围必须为 `any`，且不能受模型、账号或预算限制。

## 隐私

- 洞察在本机保存 magpie 请求记录的副本，最多 366 天：macOS 上位于 `~/Library/Caches/magpie-insights/`，其他系统位于 `~/.cache/magpie-insights/`。
- 只有你或助手打开某个会话或搜索对话内容时，洞察才读取会话的对话。只有你或助手查看提问列表时，它才从 Agent 自己的文件中读取每个提问的时间和开头文字。提问列表只保留在内存中。为了用名称显示会话和子 Agent，它读取 magpie 的会话标题、Claude Code 为每个子 Agent 记下的简短任务描述；magpie 开启了网关对话录制时，还读取录制中的标题或第一条消息。这些名称只保留在内存中。以上内容都不会从另一台电脑上的 magpie 读取。关闭 `showConversation` 后，任何对话都不再读取。
- 展开一条请求时，洞察从 Agent 自己的会话文件或 magpie 的录制中读取该请求新增的内容和模型的回答；如果你在 magpie 中开启了请求存档，还会从存档中查找完整的请求。
- AI 助手只在你发送消息、处理它的操作卡片、让回复继续或压缩对话时运行。它把对话、打开它时所在视图的文字快照以及工具读到的数据，经 magpie 网关发给你选择的模型。查看 magpie 的版本说明和提交记录时，它会访问 `usemagpie.ai` 和 `api.github.com`。
- 每个 magpie 地址（`url`）有各自的请求记录和 AI 对话。更换地址时，还在进行的回复会停止，对话不会经由另一个 magpie 继续。
- 指纹检测只在你点击时发送固定的题目，请求计入所选账号的额度，回答和结果保存在本机的缓存目录。Codex 和 Claude Code 在空目录中运行，关闭工具，不保存会话。Dubias 的参考库在第一次检测或点「更新」时从 `lm.ikale.io` 或 `cdn.jsdmirror.com` 下载。
- 搜索网页和读取网页默认关闭，需在设置中开启（`webTools`）。开启后，助手写出的搜索词和网址会离开本机。有一道检查会拒绝含有 key、账号邮箱或从会话中复制的长段文字的请求，但拦不住其他数据，例如目录、key 或账号的名称、数字，以及较短或改写过的会话内容。
- 你确认之前，magpie 不会有任何修改；确认后的修改通过 magpie 自己的 API 或 `magpie` 命令执行。洞察不直接写入 magpie 的文件，自身设置保存在 `~/.config/magpie/magpie-insights/config.json`。

## 故障排查

- **页面提示服务没有响应**：端口 4311 可能被其他程序占用（`lsof -nP -iTCP:4311 -sTCP:LISTEN`）。在插件选项中换一个 `port`，或将插件关闭再开启。
- **网关 Key 限额要求填写 key**：按上文创建管理 key，并填入「设置」。
- **「读取 magpie 用量失败」**：检查 magpie 是否在运行；如果设置了 `url`，检查该地址是否可达。

服务如何读取和统计 magpie 的记录、服务安全、全部设置项和更多故障排查，见[参考文档](docs/reference.zh-CN.md)。

## 开发

需要 Node.js 26 或更高版本和 pnpm。

```sh
pnpm install
pnpm run build        # 构建 magpie 加载的 dist/
pnpm run check        # lint、类型检查、构建和单元测试
pnpm run test:e2e     # 在本地无头 Chrome 中运行浏览器测试
pnpm run screenshots  # 用演示数据生成 docs/screenshots 中的图片
```

构建后运行 `magpie plugin add ./magpie-insights` 可从本地目录安装。目录结构、翻译、CI 和发布流程见[参考文档](docs/reference.zh-CN.md#开发)。

## 许可证

MIT，见 [LICENSE](LICENSE)。成绩单的配乐节选自 Yoiyami 的 [First Light Particles](https://opengameart.org/content/first-light-particles-%E2%80%93-cc0-atmospheric-pianoambient-track)，以 CC0 1.0 发布。
