// The page CSP is connect-src 'none', so it cannot probe whether the service is up; it can only navigate its own iframe there.
// In magpie web, magpie.service is the address magpie proxies; in the desktop window it is empty and the service is on this machine.
(async () => {
  // Must match magpie.page.service.port and options.port in package.json and SERVICE_PORT in src/shared/constants.ts.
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
    // Base styles the bridge injects into plugin pages (fonts, colors, buttons, tables); the service page uses them as is to match the magpie window.
    const base = document.querySelector('style[data-magpie="base"]')?.textContent || "";
    if (base) params.set("bc", btoa(unescape(encodeURIComponent(base))));
    if (/^https?:\/\//.test(window.magpie.service)) service = window.magpie.service;
    try {
      const options = await window.magpie.options?.get?.();
      const p = Number(options?.port);
      if (Number.isInteger(p) && p > 0 && p < 65536) port = p;
    } catch {
      /* Use the default port when options cannot be read */
    }
    // When opened from a provider or agent context menu, the window sends the action only after the page answers; wait briefly for it before navigating.
    const action = await new Promise((resolve) => {
      window.magpie.onAction?.(resolve);
      setTimeout(() => resolve(null), 250);
    });
    if (action?.provider?.id) params.set("provider", action.provider.id);
    if (action?.agent?.id) params.set("agent", action.agent.id);
  } catch {
    /* Without the bridge, use the page's own default appearance */
  }

  // The page plays its entrance once, as it follows this one (src/ui/entrance.ts).
  params.set("enter", "1");
  // Straight from 127.0.0.1 the page may load its script from the service, where WebKit keeps it cached;
  // through magpie web it carries the script inline (src/server/page.ts).
  if (!service) params.set("ext", "1");
  // In a browser magpie names its window's origin in this page's address; the service page sends what it
  // asks of magpie's window (its settings, which may hold the admin key) to that origin only.
  const parentOrigin = new URLSearchParams(location.search).get("_o");
  if (parentOrigin) params.set("_o", parentOrigin);
  // WebKit reports no error when the target refuses the connection; the iframe stays on this document. Going
  // there again finds a service that was restarting, and the growing interval gives a slow one time to answer,
  // since each attempt drops the one before.
  const target = `${service || `http://127.0.0.1:${port}/`}?${params.toString()}`;
  let wait = 6000;
  const retry = () => {
    said.textContent = WORDS[lang].stalled(port);
    location.replace(target);
    wait = Math.min(wait * 2, 60000);
    setTimeout(retry, wait);
  };
  setTimeout(retry, wait);
  location.replace(target);
})();
