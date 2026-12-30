# magpie 洞察（Insights）

[English](README.md) | 简体中文

magpie 的用量和账号页面，也能测出账号回答时用的到底是哪个模型。

<p align="center"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/hero-zh.webp" alt="magpie 洞察：总览、查出换了模型的账号和手机布局" width="100%"></p>

## 功能

- 测账号有没有把你选的模型换成别的。可以几个账号、几个模型一起测，不对的会标出来，并写上它更像哪个模型。订阅账号测出不对，可以当场停用。
- 看钱花在哪些项目、会话和模型上，今天比昨天多花的是哪一块，照这样用到月底大概多少。
- 看每个账号的额度还剩多少，大概什么时候用完，什么时候重置。
- 看请求为什么失败，哪些需要你去处理。
- 翻 Claude Code 和 Codex 的会话，图片和流程图都能直接看，也能看到每个提问花了多少钱，派出去的子 Agent 各干了什么、花了多少。正在跑的会话会自己刷新。
- 问 AI 助手，不用自己找。它能读对话，告诉你今天都干了什么；也能改 magpie 的配置，改之前会先给你看一遍。
- 把一段时间的使用记录做成一组图，叫「成绩单」，可以发给朋友看。

<table>
<tr><td colspan="2"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/checks-zh.webp" alt="指纹检测"></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/overview-zh.webp" alt="总览"></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/usage-zh.webp" alt="用量"></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/analysis-zh.webp" alt="多维分析"></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/requests-zh.webp" alt="明细与会话"></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/accounts-zh.webp" alt="账号与限额"></td><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/ai-zh.webp" alt="AI 助手"></td></tr>
<tr><td width="50%" valign="top"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/overview-dark-zh.webp" alt="深色主题"></td><td width="50%" valign="top" align="center"><img src="https://raw.githubusercontent.com/vika2603/magpie-insights/main/docs/screenshots/phone-zh.webp" width="200" alt="手机上"></td></tr>
</table>

## 安装

在 magpie 的插件页搜 Insights，或者[点这里打开](https://usemagpie.ai/p/magpie-insights)，再点「安装」。命令行是 `magpie plugin add magpie-insights`。

装好后在侧边栏点「洞察」。需要 magpie 0.1.2836 或更高版本。

## 说明

- 用量记录存在你自己的电脑上。会话内容也是从本机读的，不想让它读，可以在设置里关掉。
- 用 AI 助手或检测模型时，内容会经 magpie 发给对应的模型。检测要用掉一些账号额度，点了才会跑。
- 检测结果是统计判断，可以参考，不能当证据。

[全部功能](https://github.com/vika2603/magpie-insights/blob/main/docs/reference.zh-CN.md#显示内容) · [设置](https://github.com/vika2603/magpie-insights/blob/main/docs/reference.zh-CN.md#配置) · [隐私](https://github.com/vika2603/magpie-insights/blob/main/docs/reference.zh-CN.md#隐私) · [故障排查](https://github.com/vika2603/magpie-insights/blob/main/docs/reference.zh-CN.md#故障排查) · [开发](https://github.com/vika2603/magpie-insights/blob/main/docs/reference.zh-CN.md#开发)

MIT 许可证。成绩单的配乐节选自 Yoiyami 的 [First Light Particles](https://opengameart.org/content/first-light-particles-%E2%80%93-cc0-atmospheric-pianoambient-track)（CC0 1.0）。
