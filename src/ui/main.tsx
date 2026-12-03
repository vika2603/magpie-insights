import React from "react";
import { createRoot } from "react-dom/client";
import { resolveLang, setLangSource, t } from "../shared/i18n";
import { App, applyThemeFromQuery } from "./App";
import "./styles/app.css";
import "./styles/settings.css";
import "./styles/floating-ai.css";

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: string }> {
  state = { error: "" };

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err || t("渲染异常")) };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, maxWidth: 520, margin: "40px auto", fontSize: 13 }}>
          <b style={{ color: "var(--red)" }}>{t("界面渲染遇到异常")}</b>
          <p style={{ color: "var(--muted)", margin: "8px 0 14px", wordBreak: "break-word" }}>{this.state.error}</p>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
            {t("刷新页面")}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// 必须在首帧渲染前同步应用主题与 token，且不能等待 DOMContentLoaded：
// 远程 Cloudflare Access 网页端的 AI 流式 HTML 响应在生成完成前不会闭合 </body></html>，
// 若等待 DOMContentLoaded 会导致流式期间整页黑屏直到回复结束才渲染。
applyThemeFromQuery(new URLSearchParams(window.location.search));

// The server picked the language (magpie's, else the browser's) and wrote it on <html lang>.
const pageLang = resolveLang(document.documentElement.lang);
setLangSource(() => pageLang);
document.title = t("洞察");

let rootEl = document.getElementById("app");
if (!rootEl) {
  rootEl = document.createElement("div");
  rootEl.id = "app";
  document.body.appendChild(rootEl);
}
createRoot(rootEl).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);
