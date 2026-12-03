// 页面的 CSP 是 connect-src 'none'，无法探测服务是否在线，只能把自身所在的 iframe 导航过去。
// magpie web 中 magpie.service 是 magpie 代为转发的地址；桌面窗口中为空，服务在本机。
(async () => {
  // 与 package.json 的 magpie.page.service.port、options.port 和 src/shared/constants.ts 的 SERVICE_PORT 一致。
  const DEFAULT_PORT = 4311;
  const WORDS = {
    zh: {
      opening: "正在打开洞察…",
      stalled: (port) => `洞察服务没有响应（127.0.0.1:${port}）。在 magpie 的插件页关闭再打开本插件可以重启服务。`,
    },
    en: {
      opening: "Opening Insights…",
      stalled: (port) =>
        `The Insights service is not responding (127.0.0.1:${port}). Turn the plugin off and on again on magpie's Plugins page to restart it.`,
    },
  };
  const said = document.getElementById("said");
  let lang = /^zh/i.test(navigator.language || "") ? "zh" : "en";
  said.textContent = WORDS[lang].opening;

  let port = DEFAULT_PORT;
  const params = new URLSearchParams();
  let service = "";
  try {
    const t = await Promise.race([
      window.magpie.ready,
      new Promise((_, rej) => setTimeout(() => rej(new Error("bridge timeout")), 2000)),
    ]);
    params.set("theme", t.dark ? "dark" : "light");
    if (t.lang) {
      params.set("lang", t.lang);
      lang = /^zh/i.test(t.lang) ? "zh" : "en";
      said.textContent = WORDS[lang].opening;
    }
    const tokens = {};
    for (const [k, v] of Object.entries(t.tokens || {})) if (String(v).trim()) tokens[k] = String(v).trim();
    params.set("tk", btoa(unescape(encodeURIComponent(JSON.stringify(tokens)))));
    // bridge 给插件页注入的基础样式（字体、颜色、按钮、表格等），服务页原样使用，与 magpie 窗口一致。
    const base = document.querySelector('style[data-magpie="base"]')?.textContent || "";
    if (base) params.set("bc", btoa(unescape(encodeURIComponent(base))));
    if (/^https?:\/\//.test(window.magpie.service)) service = window.magpie.service;
    try {
      const options = await window.magpie.options?.get?.();
      const p = Number(options?.port);
      if (Number.isInteger(p) && p > 0 && p < 65536) port = p;
    } catch {
      /* 读不到选项时用默认端口 */
    }
    // 从供应商或 Agent 的右键菜单打开时，窗口在页面应答后才发来动作，稍等它再跳转。
    const action = await new Promise((resolve) => {
      window.magpie.onAction?.(resolve);
      setTimeout(() => resolve(null), 250);
    });
    if (action?.provider?.id) params.set("provider", action.provider.id);
    if (action?.agent?.id) params.set("agent", action.agent.id);
  } catch {
    /* 没有 bridge 时使用页面自带的默认外观 */
  }

  // 目标地址拒绝连接时 WebKit 不报错，iframe 停留在本文档。
  setTimeout(() => {
    said.textContent = WORDS[lang].stalled(port);
  }, 6000);
  location.replace(`${service || `http://127.0.0.1:${port}/`}?${params.toString()}`);
})();
