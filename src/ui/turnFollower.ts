// The running turn the page follows. Its events come from one source at a time: a stream, or, for a page that cannot
// fetch, the document itself, which the service goes on writing when it was asked for while the turn ran. A stream opens
// with the whole conversation as it is then, so one that takes the place of a source, whether that was cut off or still
// in use, leaves no gap and repeats nothing.
import type { AiEvent, AiEvents } from "../shared/types";
import { HttpError, mode, NetworkError, stream } from "./transport";

declare global {
  interface Window {
    __aiEv?: (name: string, data?: unknown) => void;
  }
}

/** The waits before the service is asked again for a stream that was cut or refused, the last one from then on. */
const RETRY_MS = [800, 1600, 2400, 4000, 5000];
/** So many failures in a row go unsaid; the page is told of the next one. */
const SAY_AFTER = 2;
/**
 * The service writes to the document every 5 s at least (PING_MS in follow.ts), and nothing else tells the page that it
 * was cut off: it is given up after this long without a word.
 */
const SILENT_MS = 12_000;
/** The same while no ping came through yet: a proxy may hold back writes as small as that. */
const UNPROVEN_MS = 60_000;
/** A page that cannot fetch is loaded again to follow a turn, this long after it was loaded at the earliest. */
const RELOAD_MS = 3000;

const loadedAt = Date.now();
const sleep = (ms: number): Promise<void> => new Promise((r) => window.setTimeout(r, ms));

// The document's scripts call this as they load. What they bring before the page follows them is kept.
const early: [string, unknown][] = [];
let onChunk = (name: string, data: unknown): void => void early.push([name, data]);
window.__aiEv = (name, data) => onChunk(name, data);

export interface TurnHost {
  onEvent(event: AiEvent): void;
  /** The service has the conversation no more. */
  onGone(): void;
  /** The service has not answered several times in a row; it is asked again until it does. */
  onSilence(): void;
  /** Loads the page again with the conversation, as one that cannot fetch follows a turn. */
  reload(id: string): void;
}

export interface TurnFollower {
  /** Whether a source is in use, if only being asked for. */
  active(): boolean;
  /** Takes the events the document carries, of the conversation it was loaded with, until the page can fetch. */
  readDocument(id: string): void;
  /** Follows a conversation's running turn, unless a source is in use. */
  follow(id: string): void;
  /**
   * Sends a message. Once the service has it, `taken` is given the conversation it went to and says whether the page
   * shows that one: the message's own stream then takes the place of the source in use, which goes on until then.
   * Resolves at that moment, and rejects when the service did not take the message.
   */
  send(params: URLSearchParams, body: unknown, taken: (id: string) => boolean): Promise<void>;
  /** Stops following; the turn goes on at the service. */
  leave(): void;
}

export function createTurnFollower(host: TurnHost, io = { mode, stream }): TurnFollower {
  /** Ends the source in use; null while there is none. */
  let end: (() => void) | null = null;

  const leave = (): void => {
    const ending = end;
    end = null;
    ending?.();
  };
  const use = (ending: () => void): void => {
    leave();
    end = ending;
  };
  const tell = (name: string, data: unknown): void => {
    if (name === "done") leave();
    host.onEvent({ name, data } as AiEvent);
  };

  /** Reads a conversation's events until its turn ends, over as many streams as it takes; `cuts` of them were cut. */
  const read = async (id: string, signal: AbortSignal, cuts = 0): Promise<void> => {
    for (let failed = cuts; !signal.aborted; failed++) {
      if (failed) await sleep(RETRY_MS[Math.min(failed, RETRY_MS.length) - 1]);
      if (signal.aborted) return;
      try {
        await io.stream("ai-chat", { thread: id }, { signal }, (name, data) => {
          if (signal.aborted) return;
          failed = 0;
          tell(name, data);
        });
      } catch (e) {
        if (!signal.aborted && e instanceof HttpError && e.status === 404) {
          leave();
          host.onGone();
        }
      }
      if (signal.aborted) return;
      if (failed === SAY_AFTER) host.onSilence();
    }
  };

  const follow = (id: string): void => {
    if (end) return;
    const ac = new AbortController();
    use(() => ac.abort());
    void io.mode().then(async (m) => {
      if (m === "fetch") return read(id, ac.signal);
      await sleep(loadedAt + RELOAD_MS - Date.now());
      if (!ac.signal.aborted) host.reload(id);
    });
  };

  return {
    active: () => end !== null,
    follow,
    leave,

    readDocument(id) {
      const giveUp = (): void => {
        leave();
        follow(id);
      };
      let heard = Date.now();
      let patience = UNPROVEN_MS;
      const watch = window.setInterval(() => {
        if (Date.now() - heard >= patience) giveUp();
      }, 1000);
      const ending = (): void => {
        window.clearInterval(watch);
        onChunk = () => {};
      };
      use(ending);
      onChunk = (name, data) => {
        heard = Date.now();
        if (name === "ping") patience = SILENT_MS;
        else tell(name, data);
      };
      for (const [name, data] of early.splice(0)) onChunk(name, data);
      void io.mode().then((m) => {
        if (m === "fetch" && end === ending) giveUp();
      });
    },

    send(params, body, taken) {
      const ac = new AbortController();
      let id = "";
      return new Promise((resolve, reject) => {
        const onEvent = (name: string, data: unknown): void => {
          if (ac.signal.aborted) return;
          if (!id) {
            id = (data as AiEvents["thread"]).thread?.id || "";
            resolve();
            if (!taken(id)) {
              ac.abort();
              return;
            }
            use(() => ac.abort());
          }
          tell(name, data);
        };
        io.stream("ai-chat", params, { body, signal: ac.signal }, onEvent)
          .then(() => {
            if (!id) throw new NetworkError("the service's answer held nothing");
            return read(id, ac.signal, 1);
          })
          .catch(reject);
      });
    },
  };
}
