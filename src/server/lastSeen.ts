// When the page was last open, kept on disk, so that Overview can say what happened while nobody looked. The page asks
// for something every few seconds while it is in view and for nothing while it is hidden (ui/poll.ts).
import fs from "node:fs";
import path from "node:path";
import { HOUR } from "../shared/constants.ts";

/** Without a request of the page for this long, nobody was looking. */
const AWAY_MS = 2 * HOUR;
/** How long after coming back it is still said. */
const SAID_MS = HOUR;
/** The time is written down this often at most. */
const SAVE_MS = 5 * 60_000;

export class LastSeen {
  private readonly file: string;
  private at = 0;
  private savedAt = 0;
  private away: { from: number; until: number } | null = null;

  constructor(file: string) {
    this.file = file;
    try {
      const at = Number(JSON.parse(fs.readFileSync(file, "utf8"))?.at);
      if (at > 0) this.at = at;
    } catch {
      // Never open before, or a file that does not parse.
    }
  }

  /** The page asked for something. */
  note(now = Date.now()): void {
    if (this.at && now - this.at >= AWAY_MS) this.away = { from: this.at, until: now };
    this.at = now;
    if (now - this.savedAt < SAVE_MS) return;
    this.savedAt = now;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file, JSON.stringify({ at: now }), { mode: 0o600 });
    } catch {
      // Kept in memory; a later request writes it again.
    }
  }

  /** When the page was open before a while without it that ended less than an hour ago; 0 without one. */
  before(now = Date.now()): number {
    return this.away && now - this.away.until < SAID_MS ? this.away.from : 0;
  }
}
