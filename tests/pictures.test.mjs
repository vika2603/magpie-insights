// Pictures on this computer that a conversation names (src/server/pictures.ts): only what is one by its content is given.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { localPicture, pictureType } from "../src/server/pictures.ts";

test("a picture is told by how its bytes begin", () => {
  const typeOf = (s) => pictureType(Buffer.from(s, "latin1"));
  assert.equal(typeOf("\x89PNG\r\n\x1a\nx"), "image/png");
  assert.equal(typeOf("\xff\xd8\xff\xe0"), "image/jpeg");
  assert.equal(typeOf("GIF89a"), "image/gif");
  assert.equal(typeOf("RIFF1234WEBPVP8 "), "image/webp");
  assert.equal(typeOf('<?xml version="1.0"?>\n<!-- net -->\n<svg xmlns="x">'), "image/svg+xml");
  for (const other of ["", "root:x:0:0", "<html><svg>", "PNG"]) assert.equal(typeOf(other), "");
});

test("a file is given by its whole path or address when it is a picture, and nothing else is", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "insights-pictures-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const png = path.join(dir, "a net.png");
  fs.writeFileSync(png, Buffer.from("\x89PNG\r\n\x1a\nnet", "latin1"));
  const secret = path.join(dir, "secret.png");
  fs.writeFileSync(secret, "the words of a key");
  assert.match(await localPicture(png), /^data:image\/png;base64,/);
  assert.match(await localPicture(pathToFileURL(png).href), /^data:image\/png;base64,/);
  for (const other of [secret, dir, "a net.png", "../a net.png", path.join(dir, "none.png"), "file://%", ""])
    assert.equal(await localPicture(other), null, other);
});
