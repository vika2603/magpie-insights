import React from "react";
import { createRoot } from "react-dom/client";
import { resolveLang, setLangSource, t } from "../shared/i18n";
// The bundle's one stylesheet takes the sheets in the order they are first imported, which is their cascade order:
// these come before App, whose components import some of them again.
import "./styles/base.css";
import "./styles/header.css";
import "./styles/filter-bar.css";
import "./styles/figures.css";
import "./styles/tables.css";
import "./styles/cache-loss.css";
import "./styles/controls.css";
import "./styles/failures.css";
import "./styles/requests.css";
import "./styles/phone.css";
import "./styles/accounts-analysis.css";
import "./styles/popovers.css";
import "./styles/pick-list.css";
import "./styles/settings.css";
import "./styles/ai.css";
import "./styles/ai-sidebar.css";
import "./styles/action-card.css";
import "./styles/floating-ai.css";
import "./styles/loading.css";
import "./styles/hub.css";
import "./styles/report-card.css";
import "./styles/entrance.css";
import { App } from "./App";
import { playEntrance } from "./entrance";
import { applyThemeFromQuery } from "./theme";

class AppErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: string }> {
  override state = { error: "" };

  static getDerivedStateFromError(err: unknown) {
    return { error: err instanceof Error ? err.message : String(err || t("Render error")) };
  }

  override render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 24, maxWidth: 520, margin: "40px auto", fontSize: 13 }}>
          <b style={{ color: "var(--red-ink)" }}>{t("A rendering error occurred")}</b>
          <p style={{ color: "var(--muted)", margin: "8px 0 14px", wordBreak: "break-word" }}>{this.state.error}</p>
          <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
            {t("Refresh page")}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// Apply the theme and tokens synchronously before the first render, without waiting for DOMContentLoaded:
// the streamed AI HTML response on the remote Cloudflare Access web page does not close </body></html>
// until generation ends, so waiting would leave the page black for the whole reply.
applyThemeFromQuery(new URLSearchParams(window.location.search));

// The server picked the language (magpie's, else the browser's) and wrote it on <html lang>.
const pageLang = resolveLang(document.documentElement.lang);
setLangSource(() => pageLang);
document.title = t("Insights");
playEntrance();

createRoot(document.getElementById("app")!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);
