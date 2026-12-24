// Follows a running AI turn on one response until the turn ends or the client goes away: as SSE, or as <script> chunks
// at the end of a document that was asked for while the turn ran, which a page that cannot fetch relies on.
import type http from "node:http";
import type { AiEventName, AiEvents } from "../shared/types.ts";
import type { AiListener, AiStore, AiThread } from "./ai/index.ts";

export interface TurnWriter {
  event<K extends AiEventName>(name: K, data: AiEvents[K]): void;
  ping(): void;
  end(): void;
}

/**
 * How often a response is written to while there is nothing to say: proxies close one that stays silent, and a page
 * takes its document for cut off after a little over two of these (SILENT_MS in src/ui/turnFollower.ts).
 */
const PING_MS = 5000;

export function sseWriter(res: http.ServerResponse): TurnWriter {
  return {
    event: (name, data) => {
      if (!res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    ping: () => {
      if (!res.writableEnded) res.write(": ping\n\n");
    },
    end: () => {
      if (!res.writableEnded) res.end();
    },
  };
}

const scriptJson = (v: unknown): string => JSON.stringify(v).replace(/</g, "\\u003c");

/** Events call `window.__aiEv` (src/ui/turnFollower.ts); `tail` closes the document once the turn ends. */
export function scriptWriter(res: http.ServerResponse, tail: string): TurnWriter {
  return {
    event: (name, data) => {
      if (!res.writableEnded)
        res.write(`<script>window.__aiEv&&window.__aiEv(${scriptJson(name)},${scriptJson(data)});</script>\n`);
    },
    ping: () => {
      if (!res.writableEnded) res.write(`<script>window.__aiEv&&window.__aiEv("ping");</script>\n`);
    },
    end: () => {
      if (!res.writableEnded) res.end(tail);
    },
  };
}

/** `greet` first sends the thread itself; a streamed page already carries it in its state. */
export function followTurn(
  res: http.ServerResponse,
  store: AiStore,
  thread: AiThread,
  out: TurnWriter,
  { greet }: { greet: boolean },
): void {
  // The client may have left while the response was being prepared; its close event is past.
  if (res.destroyed) return;
  if (greet) out.event("thread", { thread: store.serialize(thread) });
  if (!thread.running) {
    out.event("done", { thread: store.serialize(thread), threads: store.list(), storage: store.fault() });
    out.end();
    return;
  }
  const ping = setInterval(() => out.ping(), PING_MS);
  ping.unref?.();
  const stop = (): void => {
    clearInterval(ping);
    thread.listeners.delete(onEvent);
  };
  const onEvent: AiListener = (event, data) => {
    out.event(event, data);
    if (event === "done") {
      stop();
      out.end();
    }
  };
  thread.listeners.add(onEvent);
  res.on("close", stop);
}
