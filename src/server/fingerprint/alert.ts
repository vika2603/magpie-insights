// Alerts of a check that ran by itself: a notification of this computer, and a message to an address the reader gave.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { msg } from "../../shared/i18n.ts";
import { TextError } from "../magpie.ts";

export interface Alert {
  title: string;
  text: string;
}

export interface AlertTo {
  notify: boolean;
  /** An http(s) address; "" for none. */
  webhook: string;
}

const WAIT_MS = 10_000;
const run = promisify(execFile);

export const canNotify = process.platform === "darwin" || process.platform === "linux";

async function notify({ title, text }: Alert): Promise<void> {
  const script = "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";
  if (process.platform === "darwin") await run("osascript", ["-e", script, title, text], { timeout: WAIT_MS });
  else await run("notify-send", ["--app-name=Insights", "--", title, text], { timeout: WAIT_MS });
}

/** What the service behind an address reads a text message from; the rest take one of these fields. */
export function messageFor(webhook: string, { title, text }: Alert): Record<string, unknown> {
  const { hostname, pathname } = new URL(webhook);
  const whole = `${title}\n${text}`;
  if (/(^|\.)discord(app)?\.com$/.test(hostname)) return { content: whole };
  if (/(^|\.)(feishu\.cn|larksuite\.com)$/.test(hostname)) return { msg_type: "text", content: { text: whole } };
  if (/(^|\.)(dingtalk\.com|weixin\.qq\.com)$/.test(hostname)) return { msgtype: "text", text: { content: whole } };
  if (/(^|\.)slack\.com$/.test(hostname) || pathname.endsWith("/sendMessage")) return { text: whole };
  return { title, body: text, text: whole };
}

const masked = (text: string): string => text.replace(/([\w.+-]{1,2})[\w.+-]*@([\w.-]+)/g, "$1***@$2");

async function post(webhook: string, alert: Alert): Promise<void> {
  const res = await fetch(webhook, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(messageFor(webhook, { title: alert.title, text: masked(alert.text) })),
    signal: AbortSignal.timeout(WAIT_MS),
  });
  const said = await res.text();
  // Feishu, DingTalk and WeCom answer 200 to a message they refuse.
  const refused = /"(?:errcode|code)"\s*:\s*(?!0\b|200\b)-?\d+/.test(said);
  if (!res.ok || refused)
    throw new TextError(msg("The webhook refused the message: {error}"), {
      error: said.slice(0, 200) || String(res.status),
    });
}

/** Sends to each place; throws what the first that failed said, once all were tried. */
export async function sendAlert(alert: Alert, { notify: here, webhook }: AlertTo): Promise<void> {
  const sent = await Promise.allSettled([
    ...(here && canNotify ? [notify(alert)] : []),
    ...(webhook ? [post(webhook, alert)] : []),
  ]);
  const failed = sent.find((x) => x.status === "rejected");
  if (failed) throw failed.reason;
}
