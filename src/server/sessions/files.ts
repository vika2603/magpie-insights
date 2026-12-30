// The files agents keep of their sessions, read a chunk at a time: some run to hundreds of megabytes.
import fs from "node:fs";
import fsp from "node:fs/promises";
import zlib from "node:zlib";

/** The first bytes of a file packed with Zstandard, as Codex packs its older ones. */
const ZSTD = 0xfd2fb528;
/** Bytes of a file read at once. */
const CHUNK = 1 << 20;

/**
 * The bytes of a file from `from` on, unpacked where it is packed, a chunk at a time. A plain file's chunks share one buffer, as Bun
 * is slow to give back the memory of many: a chunk is valid until the next is asked for.
 */
export async function* chunksOf(file: string, from = 0): AsyncGenerator<Buffer> {
  const fh = await fsp.open(file, "r");
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let { bytesRead } = await fh.read(buf, 0, CHUNK, 0);
    if (bytesRead >= 4 && buf.readUInt32LE(0) === ZSTD) {
      const raw = fs.createReadStream(file, { highWaterMark: CHUNK });
      const unpacked = zlib.createZstdDecompress();
      // A stream's error ends the loop over what it feeds only when it is passed on.
      raw.on("error", (e) => unpacked.destroy(e));
      try {
        let left = from;
        for await (const chunk of raw.pipe(unpacked) as AsyncIterable<Buffer>) {
          if (left < chunk.length) yield chunk.subarray(left);
          left = Math.max(0, left - chunk.length);
        }
      } finally {
        raw.destroy();
      }
      return;
    }
    if (from) ({ bytesRead } = await fh.read(buf, 0, CHUNK, from));
    for (let at = from; bytesRead > 0; { bytesRead } = await fh.read(buf, 0, CHUNK, at)) {
      at += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}

const NEWLINE = 10;

/** The lines of a file from the one that begins at `from`, each with where it begins; valid until the next is asked for. */
export async function* linesOf(file: string, from = 0): AsyncGenerator<{ at: number; line: Buffer }> {
  let held: Buffer[] = [];
  let at = from;
  for await (const chunk of chunksOf(file, from)) {
    let start = 0;
    for (let nl = chunk.indexOf(NEWLINE); nl !== -1; nl = chunk.indexOf(NEWLINE, start)) {
      const piece = chunk.subarray(start, nl);
      const line = held.length ? Buffer.concat([...held, piece]) : piece;
      held = [];
      yield { at, line };
      at += line.length + 1;
      start = nl + 1;
    }
    if (start < chunk.length) held.push(Buffer.from(chunk.subarray(start)));
  }
  if (held.length) yield { at, line: Buffer.concat(held) };
}

/** The line that begins at byte `from`; null past the file's end. */
export async function lineAt(file: string, from: number): Promise<Buffer | null> {
  for await (const { line } of linesOf(file, from)) return Buffer.from(line);
  return null;
}
