// The files agents keep of their sessions, read a chunk at a time: some run to hundreds of megabytes.
import fs from "node:fs";
import fsp from "node:fs/promises";
import zlib from "node:zlib";

/** The first bytes of a file packed with Zstandard, as Codex packs its older ones. */
const ZSTD = 0xfd2fb528;
/** Bytes of a file read at once. */
const CHUNK = 1 << 20;

/**
 * The bytes of a file, unpacked where it is packed, a chunk at a time. A plain file's chunks share one buffer, as Bun
 * is slow to give back the memory of many: a chunk is valid until the next is asked for.
 */
export async function* chunksOf(file: string): AsyncGenerator<Buffer> {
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
        yield* raw.pipe(unpacked) as AsyncIterable<Buffer>;
      } finally {
        raw.destroy();
      }
      return;
    }
    for (let at = 0; bytesRead > 0; { bytesRead } = await fh.read(buf, 0, CHUNK, at)) {
      at += bytesRead;
      yield buf.subarray(0, bytesRead);
    }
  } finally {
    await fh.close();
  }
}
