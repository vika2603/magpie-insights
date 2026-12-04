# magpie-insights：约束

- 服务端口取插件选项 `port`，默认 4311。默认值写在 `package.json` 的 `magpie.page.service.port` 与 `magpie.options.port`、`src/shared/constants.ts` 的 `SERVICE_PORT` 和 `page/boot.js` 的 `DEFAULT_PORT` 中，四处须一致（`tests/manifest.test.mjs` 检查）：magpie web 按 `package.json` 转发，桌面窗口按 `boot.js` 直连，不一致时页面一直显示服务没有响应。
- magpie 从 `dist/index.mjs` 加载插件，插件再启动 `dist/server.mjs`；`dist/` 不进版本库，修改 `src/` 后须执行 `pnpm run build`，否则改动不生效，`dist/` 缺失时插件无法加载。magpie 发现目录有文件变动会自动重启宿主，构建完成即上线。
- magpie 按路径加载本插件，选项（含管理 key）也按路径保存在 `~/.config/magpie/plugins.json`。移动或重命名本目录后须 `magpie plugin add <新路径>` 并重新填写选项，否则插件页消失，Key 限额无法读取。
- 代码一律用英文，包括标识符、注释、字符串、日志和测试；中文只出现在 `src/shared/i18n-zh.ts`。界面文字以英文原文为 key，经 `src/shared/i18n.ts` 的 `t()` 输出，中文写在 `i18n-zh.ts`。key 须是字符串字面量；模块加载时建立的表用 `msg()` 标记、显示时再 `t()`，不能在模块顶层调用 `t()`。新增或修改文字后补齐中文，`tests/i18n.test.mjs` 检查缺词、多余词条、占位符，以及 `src/` 中词典以外没有中文。共视快照会显示在 AI 浮窗的「所见」预览里，因此也经过 `t()`；只发给 AI 模型的文本（系统提示、工具描述、工具结果）直接用英文写，不翻译。
