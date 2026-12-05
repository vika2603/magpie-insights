// Images attached to AI messages: which models read them, the limits a message's images keep, how a model request
// carries them through the tool loop, how they are kept beside the threads file and go with their thread, and how
// the service takes them from the page and gives them back.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import zlib from "node:zlib";
import { AiImages, IMAGE_BUDGET_BYTES, IMAGE_GRACE_MS, parseImages, userContent } from "../src/server/ai/images.ts";
import { AiStore, startAgentTurn, stopTurn } from "../src/server/ai/index.ts";
import { imagesDirOf } from "../src/server/ai/store.ts";
import { withLang } from "../src/server/lang.ts";
import { Magpie, readsImages } from "../src/server/magpie.ts";
import { createOps } from "../src/server/ops.ts";
import { createServer } from "../src/server/server.ts";
import { AI_IMAGE_MAX_BYTES, AI_IMAGE_MAX_COUNT, fmtBytes, imageScale } from "../src/shared/aiImages.ts";
import { ledgerOf, stubMagpie } from "./fixtures.mjs";

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, sum]);
};

/** A w × h RGB PNG of one colour, or of noise, which does not compress. */
function png(w, h, { noise = false, rgb = [220, 30, 30] } = {}) {
  const row = w * 3 + 1;
  const raw = noise ? crypto.randomBytes(row * h) : Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    raw[y * row] = 0;
    if (!noise) for (let x = 0; x < w; x++) raw.set(rgb, y * row + 1 + x * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const b64 = (buf) => buf.toString("base64");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "insights-images-"));

async function until(ok, what) {
  for (const end = Date.now() + 3000; !ok(); await new Promise((r) => setTimeout(r, 5))) {
    assert.ok(Date.now() < end, `timed out waiting until ${what}`);
  }
}

/** A model that keeps a copy of each request's messages; it first calls `firstTools`, then answers in text. */
function recording({ firstTools = [], imageModels = ["vision"] } = {}) {
  const requests = [];
  const magpie = stubMagpie({
    models: async () => ["vision", "text"],
    imageModels: async () => imageModels,
    chatStream: async ({ messages }) => {
      requests.push(structuredClone(messages));
      if (requests.length === 1 && firstTools.length) return { text: "", toolCalls: firstTools };
      return { text: "Red on the left.", toolCalls: [] };
    },
  });
  return { magpie, requests };
}

const lastUser = (messages) => messages.findLast((m) => m.role === "user");

const opsOf = (magpie, aiStore) =>
  createOps({
    magpie,
    ledger: ledgerOf([]),
    source: "",
    aiModel: "",
    magpieBin: "",
    aiStore,
    configStore: null,
    onUrlChanged: null,
  });

test("a model reads images only when magpie's listing names image among its input modalities", async () => {
  assert.equal(readsImages({ id: "a", modalities: { input: ["text", "image", "pdf"] } }), true);
  assert.equal(readsImages({ id: "b", modalities: { input: ["text"] } }), false);
  assert.equal(readsImages({ id: "c" }), false, "a model listed without modalities is taken not to read images");
  assert.equal(readsImages({ id: "d", modalities: { input: "image" } }), false);
  assert.equal(readsImages({ id: "e", modalities: null }), false);
  assert.equal(readsImages(null), false);

  let gets = 0;
  const listing = {
    data: [
      { id: "vision", modalities: { input: ["text", "image"] } },
      { id: "text-only", modalities: { input: ["text"] } },
      { id: "unlisted" },
    ],
  };
  const magpie = new Magpie({
    get: async () => {
      gets++;
      return { status: 200, text: JSON.stringify(listing) };
    },
  });
  assert.deepEqual(await magpie.models(), ["vision", "text-only", "unlisted"]);
  assert.deepEqual(await magpie.imageModels(), ["vision"]);
  assert.equal(gets, 1, "both read one cached listing");
});

test("the page shrinks an image's longer edge to 2000 px but keeps its shorter edge at 768 px or more, never past 8000 px on a side, and leaves a smaller image as it is", () => {
  const drawn = (w, h) => [Math.round(w * imageScale(w, h)), Math.round(h * imageScale(w, h))];
  assert.deepEqual(drawn(1600, 1000), [1600, 1000]);
  assert.deepEqual(drawn(2000, 100), [2000, 100]);
  assert.deepEqual(drawn(4000, 3000), [2000, 1500]);
  assert.deepEqual(drawn(3000, 4000), [1500, 2000]);
  // A full-page screenshot is drawn 768 px wide, where 2000 / 8000 would leave its text 300 px wide.
  assert.deepEqual(drawn(1200, 8000), [768, 5120]);
  // Past 8000 px the longer edge is cut to it, though the shorter one then drops below 768 px.
  assert.deepEqual(drawn(768, 20000), [307, 8000]);
  assert.deepEqual(drawn(1170, 25000), [374, 8000]);
  assert.deepEqual(drawn(600, 9000), [533, 8000]);
  assert.deepEqual(drawn(600, 7000), [600, 7000], "one narrower than 768 px is not shrunk within 8000 px");
  assert.equal(fmtBytes(AI_IMAGE_MAX_BYTES), "3.0 MB");
  assert.equal(fmtBytes(40 * 1024 * 1024), "40 MB");
  assert.equal(fmtBytes(2048), "2.0 KB");
});

test("a message's images are checked by their bytes: at most 4 of them, each a PNG, JPEG, WebP or GIF of 3 MB at most", () =>
  withLang("en", () => {
    const img = png(4, 3);
    const [one] = parseImages([{ name: "../../etc/shot.png", data: b64(img), w: 4, h: 3, id: "0123456789abcdef" }]);
    assert.equal(one.type, "image/png");
    assert.equal(one.name, "shot.png", "a path in the name is dropped");
    assert.equal(one.id, "0123456789abcdef", "the page's id is kept, so it shows its own copy");
    assert.deepEqual([one.w, one.h], [4, 3]);
    assert.ok(one.data.equals(img));

    // The type is what the bytes are, whatever the name says.
    const heads = [
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), "image/jpeg"],
      [Buffer.from("GIF89a\x01\x00\x01\x00"), "image/gif"],
      [Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")]), "image/webp"],
    ];
    for (const [head, type] of heads) assert.equal(parseImages([{ name: "x.png", data: b64(head) }])[0].type, type);

    const refused = (images, kept = 0) => {
      try {
        parseImages(images, kept);
      } catch (e) {
        return { message: e.message, status: e.status };
      }
      return null;
    };
    assert.deepEqual(refused([{ name: "notes.txt", data: b64(Buffer.from("hello")) }]), {
      message: "notes.txt is not a PNG, JPEG, WebP or GIF image",
      status: 400,
    });
    assert.match(refused([{ name: "logo.svg", data: b64(Buffer.from("<svg/>")) }]).message, /not a PNG/);
    assert.match(refused([{ name: "bad.png", data: "%%% not base64" }]).message, /not a PNG/);
    const big = Buffer.concat([img, Buffer.alloc(AI_IMAGE_MAX_BYTES)]);
    assert.deepEqual(refused([{ name: "big.png", data: b64(big) }]), {
      message: "big.png is larger than 3.0 MB",
      status: 400,
    });
    const many = Array.from({ length: AI_IMAGE_MAX_COUNT + 1 }, () => ({ name: "a.png", data: b64(img) }));
    assert.deepEqual(refused(many), { message: "A message takes up to 4 images", status: 400 });
    // Images sent again from earlier in the thread count toward the 4.
    assert.match(refused([{ name: "a.png", data: b64(img) }], AI_IMAGE_MAX_COUNT).message, /up to 4/);

    // An id of another form, or one given twice, is replaced by a new one.
    const ids = parseImages([
      { data: b64(img), id: "../x" },
      { data: b64(img), id: "0123456789abcdef" },
      { data: b64(img), id: "0123456789abcdef" },
    ]).map((x) => x.id);
    assert.equal(new Set(ids).size, 3);
    assert.equal(ids[1], "0123456789abcdef");
    assert.ok(ids.every((id) => /^[0-9a-f]{16}$/.test(id)));
  }));

test("a message's images reach the model as data URLs on every step of the tool loop, while the history, the saved file and the page keep references", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const store = new AiStore(20, file);
    const noChart = { id: "c1", type: "function", function: { name: "render_chart", arguments: "{}" } };
    const { magpie, requests } = recording({ firstTools: [noChart] });
    const img = png(8, 6);
    const th = store.create({ model: "vision" });
    const refs = await store.putImages(th, parseImages([{ name: "shot.png", data: b64(img), w: 8, h: 6 }]));
    startAgentTurn({
      magpie,
      ledger: ledgerOf([]),
      store,
      threadId: th.id,
      userText: "What colours?",
      images: refs,
      model: "vision",
      bin: "",
    });
    await until(() => !th.running, "the turn ends");

    assert.equal(requests.length, 2, "the model is asked again after its tool call");
    for (const messages of requests) {
      assert.deepEqual(lastUser(messages).content, [
        { type: "text", text: "What colours?" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${b64(img)}` } },
      ]);
    }
    assert.equal(requests[1].at(-1).role, "tool", "the tool result follows the user message in the second request");

    const kept = lastUser(th.messages).content[1].image_url.url;
    assert.equal(kept, `insights-image:${refs[0].id}.png`);
    await store.flush();
    const saved = fs.readFileSync(file, "utf8");
    assert.ok(!saved.includes(b64(img)), "the threads file holds no image bytes");
    assert.deepEqual(JSON.parse(saved).threads[0].items[0].images, refs);
    const view = JSON.stringify(store.serialize(th));
    assert.ok(!view.includes(b64(img)), "the page's view of the thread holds no image bytes");
    assert.deepEqual(store.serialize(th).items[0].images, [
      { id: refs[0].id, name: "shot.png", type: "image/png", bytes: img.length, w: 8, h: 6 },
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a model that does not read images gets a note where each image was, and so does any model once an image is no longer kept", async () => {
  const store = new AiStore();
  const { magpie, requests } = recording();
  const th = store.create({ model: "text" });
  const refs = await store.putImages(th, parseImages([{ name: "a.png", data: b64(png(2, 2)) }]));
  const ask = (userText, model, images = []) =>
    startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText, images, model, bin: "" });

  ask("Look", "text", refs);
  await until(() => !th.running, "the first turn ends");
  const [text, note] = lastUser(requests[0]).content;
  assert.deepEqual(text, { type: "text", text: "Look" });
  assert.equal(note.type, "text");
  assert.match(note.text, /left out because the model in use does not read images/);

  await store.images.remove(th.id);
  ask("And now?", "vision");
  await until(() => !th.running, "the second turn ends");
  const first = requests[1].find((m) => m.role === "user");
  assert.match(first.content[1].text, /no longer kept/);
  assert.equal(lastUser(requests[1]).content, "And now?");
});

test("a message of images only starts a thread titled Image, with no empty text part", async () => {
  const store = new AiStore();
  const { magpie, requests } = recording();
  const th = store.create({ model: "vision" });
  const refs = await store.putImages(th, parseImages([{ name: "a.png", data: b64(png(2, 2)) }]));
  startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: "", images: refs, bin: "" });
  await until(() => !th.running, "the turn ends");
  await withLang("en", () => assert.equal(store.serialize(th).title, "Image"));
  assert.deepEqual(th.items[0], { role: "user", text: "", at: th.items[0].at, images: refs });
  assert.equal(lastUser(requests[0]).content.length, 1);
  assert.equal(lastUser(requests[0]).content[0].type, "image_url");
});

test("a message with images sent while the turn waits for a card declines the card, and the model gets the images with it", async () => {
  const store = new AiStore();
  const issue = {
    id: "w1",
    type: "function",
    function: { name: "manage_gateway_key", arguments: JSON.stringify({ action: "issue", ttl: "1h", name: "ci" }) },
  };
  const { magpie, requests } = recording({ firstTools: [issue] });
  const th = store.create({ model: "vision" });
  const ask = (userText, images = []) =>
    startAgentTurn({
      magpie,
      ledger: ledgerOf([]),
      store,
      threadId: th.id,
      userText,
      images,
      model: "vision",
      canWrite: true,
      bin: "",
    });
  ask("issue a key for ci");
  await until(() => th.items.some((x) => x.role === "action"), "the card is shown");
  await until(() => store.serialize(th).waiting, "the turn waits");
  const refs = await store.putImages(th, parseImages([{ name: "why.png", data: b64(png(2, 2)) }]));
  ask("not this, look at this instead", refs);
  await until(() => !th.running, "the turn ends");

  assert.equal(th.items.find((x) => x.role === "action").status, "canceled");
  assert.deepEqual(th.items.filter((x) => x.role === "user").at(-1).images, refs);
  const result = JSON.parse(requests[1].find((m) => m.role === "tool").content);
  assert.equal(result.status, "declined");
  assert.equal(result.userMessage, "not this, look at this instead");
  const [text, image] = lastUser(requests[1]).content;
  assert.deepEqual(text, { type: "text", text: "not this, look at this instead" });
  assert.match(image.image_url.url, /^data:image\/png;base64,/);
});

test("images are kept beside the threads file, a directory per thread; they go with their thread when it is deleted, and once no instance uses an evicted one's", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const store = new AiStore(2, file);
    const imgDir = imagesDirOf(file);
    assert.equal(imgDir, path.join(dir, "ai-threads-images"));
    const data = png(3, 3);
    const one = () => parseImages([{ name: "a.png", data: b64(data) }]);

    const a = store.create();
    const [ra] = await store.putImages(a, one());
    const kept = path.join(imgDir, a.id, `${ra.id}.png`);
    assert.ok(fs.readFileSync(kept).equals(data));
    assert.equal(fs.statSync(kept).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(imgDir, a.id)).mode & 0o777, 0o700);
    assert.ok((await store.images.read(a.id, ra)).equals(data));
    assert.equal(await store.images.read(a.id, { id: "../../../etc", type: "image/png" }), null);

    store.restoreMs = 20;
    store.remove(a.id);
    await until(() => !fs.existsSync(path.join(imgDir, a.id)), "the deleted thread's images are gone");

    const b = store.create();
    b.updatedAt = 1;
    await store.putImages(b, one());
    const c = store.create();
    c.updatedAt = 2;
    await store.putImages(c, one());
    store.create();
    assert.equal(store.get(b.id), null, "b is evicted");
    await store.flush();
    await new Promise((r) => setTimeout(r, 20));
    // Another service may still show the evicted thread; once nobody used its images for 10 minutes, a start removes them.
    assert.ok(fs.existsSync(path.join(imgDir, b.id)));
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(path.join(imgDir, b.id), old, old);
    await new AiStore(2, file).swept;
    assert.ok(!fs.existsSync(path.join(imgDir, b.id)));
    assert.ok(fs.existsSync(path.join(imgDir, c.id)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a start keeps the images an instance showed or sent in the last 10 minutes, though the file does not name their thread", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const imgDir = imagesDirOf(file);
    fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [] }));
    const ref = { id: "0123456789abcdef", type: "image/png" };
    const backdate = (id) => {
      const old = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(imgDir, id), old, old);
    };
    for (const id of ["eeeeeeee", "ffffffff"]) {
      fs.mkdirSync(path.join(imgDir, id), { recursive: true });
      fs.writeFileSync(path.join(imgDir, id, `${ref.id}.png`), png(1, 1));
      backdate(id);
    }
    // Another instance, such as the service a restart replaces, shows one thread's image and sends the other's.
    const other = new AiImages(imgDir);
    assert.ok(await other.read("eeeeeeee", ref));
    const history = [{ role: "user", content: userContent("", [{ ...ref, name: "a.png", bytes: 1, w: 1, h: 1 }]) }];
    await other.inline("ffffffff", history, true, new Map());
    await new AiStore(20, file).swept;
    assert.ok(fs.existsSync(path.join(imgDir, "eeeeeeee")), "an image just shown is kept");
    assert.ok(fs.existsSync(path.join(imgDir, "ffffffff")), "an image just sent is kept");
    backdate("eeeeeeee");
    await new AiStore(20, file).swept;
    assert.ok(!fs.existsSync(path.join(imgDir, "eeeeeeee")), "once unused for 10 minutes it goes");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("at a start, the images of threads the file does not name are removed once 10 minutes old, and none while the file does not parse", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const imgDir = imagesDirOf(file);
    const old = new Date(Date.now() - 3600_000);
    const make = (id, age) => {
      fs.mkdirSync(path.join(imgDir, id), { recursive: true });
      fs.writeFileSync(path.join(imgDir, id, "0123456789abcdef.png"), png(1, 1));
      if (age) fs.utimesSync(path.join(imgDir, id), age, age);
    };
    fs.writeFileSync(file, JSON.stringify({ version: 1, threads: [{ id: "aaaaaaaa", items: [] }] }));
    make("aaaaaaaa", old);
    make("bbbbbbbb", old);
    make("cccccccc", null);
    await new AiStore(20, file).swept;
    assert.ok(fs.existsSync(path.join(imgDir, "aaaaaaaa")), "a thread the file names keeps its images");
    assert.ok(!fs.existsSync(path.join(imgDir, "bbbbbbbb")), "an old directory no thread names is removed");
    assert.ok(fs.existsSync(path.join(imgDir, "cccccccc")), "a new one may be another service's thread");

    fs.writeFileSync(file, "{ not json");
    make("dddddddd", old);
    await new AiStore(20, file).swept;
    assert.ok(fs.existsSync(path.join(imgDir, "dddddddd")), "a file that does not parse names no thread to sweep by");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("past their budget the kept images go a whole thread at a time, the one used longest ago first, never one the caller keeps", async () => {
  const dir = tmp();
  try {
    const images = new AiImages(dir);
    const item = (id) => ({ id, name: "x.png", type: "image/png", data: Buffer.alloc(1000), w: 0, h: 0 });
    await images.put("aaaaaaa1", [item("1000000000000001")]);
    await images.put("aaaaaaa2", [item("1000000000000002")]);
    await images.put("aaaaaaa3", [item("1000000000000003")]);
    const used = { aaaaaaa1: null, aaaaaaa2: 3, aaaaaaa3: 2 };
    const lastUse = (d) => used[d.id];
    assert.deepEqual(await images.keepWithin(3000, lastUse), [], "within the budget, nothing goes");
    assert.deepEqual(await images.keepWithin(2500, lastUse), ["aaaaaaa3"]);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["aaaaaaa1", "aaaaaaa2"]);
    assert.deepEqual(await images.keepWithin(0, lastUse), ["aaaaaaa2"]);
    assert.deepEqual(fs.readdirSync(dir), ["aaaaaaa1"], "a thread the caller keeps keeps its images past the budget");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a budget pass leaves a thread's images that another instance saves after the pass listed them, a new file or one written again", async () => {
  const dir = tmp();
  try {
    const mine = new AiImages(dir);
    const other = new AiImages(dir);
    const item = (id) => ({ id, name: "x.png", type: "image/png", data: png(1, 1), w: 1, h: 1 });
    const lastUse = (d) => (Date.now() - d.changed < IMAGE_GRACE_MS ? null : d.changed);
    const listed = mine.usage.bind(mine);
    for (const [thread, saved] of [
      ["aaaaaaa1", "1000000000000002"],
      ["aaaaaaa2", "1000000000000001"],
    ]) {
      await other.put(thread, [item("1000000000000001")]);
      const old = new Date(Date.now() - 3600_000);
      fs.utimesSync(path.join(dir, thread), old, old);
      // The other instance saves a message's image once this pass has listed the directories as unused for an hour.
      mine.usage = async () => {
        const dirs = await listed();
        await other.put(thread, [item(saved)]);
        return dirs;
      };
      assert.deepEqual(await mine.keepWithin(0, lastUse), [], `${thread}'s images are kept`);
      assert.ok(await other.read(thread, { id: saved, type: "image/png" }));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Makes `file` a sparse file of `bytes`: it counts toward the images' budget without taking the disk space. */
function sparse(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  fs.truncateSync(file, bytes);
}

test("the budget never takes the images of a send in progress, nor those of a thread another instance holds and used in the last 10 minutes", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const imgDir = imagesDirOf(file);
    const one = () => parseImages([{ name: "a.png", data: b64(png(2, 2)) }]);
    // The service a restart replaces holds thread x, whose image it saved just now.
    const other = new AiStore(20, file);
    const x = other.create();
    const [rx] = await other.putImages(x, one());
    x.items.push({ role: "user", text: "x", images: [rx] });
    other.save();
    await other.flush();

    const store = new AiStore(20, file);
    await store.swept;
    const y = store.create();
    // y's earlier images take the whole budget.
    sparse(path.join(imgDir, y.id, "ffffffffffffffff.png"), IMAGE_BUDGET_BYTES + 1);
    const z = store.create();
    const [[ry], [rz]] = await Promise.all([store.putImages(y, one()), store.putImages(z, one())]);
    assert.ok(await store.images.read(y.id, ry), "a send keeps its images through the other send's budget pass");
    assert.ok(await store.images.read(z.id, rz));
    assert.ok(await other.images.read(x.id, rx), "the other instance's thread keeps its images");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("past the budget the images of threads no instance used for 10 minutes go, oldest first, but not those of a thread the file says is running, unless it says so of a thread no instance used for 30 minutes", async () => {
  const dir = tmp();
  try {
    const file = path.join(dir, "ai-threads.json");
    const imgDir = imagesDirOf(file);
    const hours = (n) => Date.now() - n * 3600_000;
    const threads = [
      { id: "a0000001", updatedAt: hours(5), items: [] },
      // An instance that was stopped while this thread ran left the mark behind.
      { id: "a0000005", updatedAt: hours(4), running: true, items: [] },
      { id: "a0000002", updatedAt: hours(1 / 3), running: true, items: [] },
      { id: "a0000003", updatedAt: hours(3), items: [] },
      { id: "a0000004", updatedAt: hours(2), items: [] },
    ];
    fs.writeFileSync(file, JSON.stringify({ version: 1, threads }));
    const mb = 1024 * 1024;
    const sizes = { a0000001: 120 * mb, a0000002: 120 * mb, a0000003: 120 * mb, a0000004: 60 * mb, a0000005: 120 * mb };
    for (const t of threads) {
      sparse(path.join(imgDir, t.id, "ffffffffffffffff.png"), sizes[t.id]);
      fs.utimesSync(path.join(imgDir, t.id), new Date(t.updatedAt), new Date(t.updatedAt));
    }
    const store = new AiStore(20, file);
    await store.swept;
    const n = store.create();
    const [rn] = await store.putImages(n, parseImages([{ name: "n.png", data: b64(png(2, 2)) }]));
    // 540 MB: a0000001, a0000005 and a0000003 bring it to 180 MB; a0000002 is running elsewhere, a0000004 is not needed.
    assert.deepEqual(fs.readdirSync(imgDir).sort(), ["a0000002", "a0000004", n.id].sort());
    assert.ok(await store.images.read(n.id, rn));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a request carries the newest 20 images at most, and a note the model can read in place of each older one", async () => {
  const store = new AiStore();
  const { magpie, requests } = recording();
  const th = store.create({ model: "vision" });
  for (let turn = 1; turn <= 6; turn++) {
    const four = Array.from({ length: 4 }, (_, i) => ({ name: `t${turn}-${i}.png`, data: b64(png(turn + 1, i + 1)) }));
    const images = await store.putImages(th, parseImages(four));
    startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: `turn ${turn}`, images, bin: "" });
    await until(() => !th.running, `turn ${turn} ends`);
  }
  const users = requests.at(-1).filter((m) => m.role === "user");
  const kinds = users.map((m) => m.content.slice(1).map((p) => (p.type === "image_url" ? "image" : "note")));
  assert.deepEqual(kinds[0], ["note", "note", "note", "note"], "the oldest message's images drop out");
  assert.ok(kinds.slice(1).every((k) => k.join() === "image,image,image,image"));
  for (const [i, part] of users[0].content.slice(1).entries()) {
    assert.match(
      part.text,
      /left out of this request/,
      `older image ${i + 1} is not told apart from one no longer kept`,
    );
  }
  assert.deepEqual(users[0].content[0], { type: "text", text: "turn 1" });
});

test("a request carries at most 20 MB of images as base64, the newest first", async () => {
  const store = new AiStore();
  const { magpie, requests } = recording();
  const th = store.create({ model: "vision" });
  const big = (name) => ({
    id: crypto.randomBytes(8).toString("hex"),
    name,
    type: "image/png",
    data: Buffer.concat([png(1, 1), crypto.randomBytes(2.9 * 1024 * 1024)]),
    w: 1,
    h: 1,
  });
  for (let turn = 1; turn <= 3; turn++) {
    const images = await store.putImages(th, [big(`a${turn}`), big(`b${turn}`), big(`c${turn}`)]);
    startAgentTurn({ magpie, ledger: ledgerOf([]), store, threadId: th.id, userText: `turn ${turn}`, images, bin: "" });
    await until(() => !th.running, `turn ${turn} ends`);
  }
  const users = requests.at(-1).filter((m) => m.role === "user");
  const urls = users.map((m) => m.content.filter((p) => p.type === "image_url").map((p) => p.image_url.url));
  const total = urls.flat().reduce((sum, url) => sum + url.length, 0);
  assert.ok(total <= 20 * 1024 * 1024, `${total} bytes of images in one request`);
  assert.deepEqual(
    urls.map((u) => u.length),
    [0, 2, 3],
    "the newest message keeps all its images, the next as many as fit, the oldest none",
  );
});

test("asking with images: refused for a model that does not read them before anything is kept; else the turn starts, the page gets each image by id, and a retry sends kept images again", () =>
  withLang("en", async () => {
    const dir = tmp();
    try {
      const file = path.join(dir, "ai-threads.json");
      const store = new AiStore(20, file);
      const { magpie, requests } = recording();
      const ops = opsOf(magpie, store);
      const q = new URLSearchParams();
      const img = png(5, 5);
      const body = { ask: "see", am: "text", images: [{ name: "a.png", data: b64(img), w: 5, h: 5 }] };

      const refused = await ops.table.ask({ q, body });
      assert.equal(refused.status, 400);
      assert.deepEqual(refused.body, {
        error: "text can't read images. Pick a model that can, or remove the images.",
        code: "no_image_input",
      });
      assert.equal(store.threads.size, 0);
      assert.ok(!fs.existsSync(imagesDirOf(file)));

      const tooMany = await ops.table.ask({
        q,
        body: { ...body, am: "vision", images: Array(5).fill(body.images[0]) },
      });
      assert.deepEqual([tooMany.status, tooMany.body.code], [400, "bad_image"]);

      const { follow: th } = await ops.table.ask({ q, body: { ...body, am: "vision" } });
      await until(() => !th.running, "the turn ends");
      const [ref] = th.items[0].images;
      const got = await ops.table.image({ q: new URLSearchParams({ thread: th.id, image: ref.id }) });
      assert.deepEqual(got, { status: 200, body: { type: "image/png", data: b64(img) } });
      const other = await ops.table.image({ q: new URLSearchParams({ thread: th.id, image: "ffffffffffffffff" }) });
      assert.deepEqual([other.status, other.body.error], [404, "This image is no longer kept"]);

      const { follow: again } = await ops.table.ask({
        q,
        body: { thread: th.id, ask: "see", am: "vision", keep: [ref.id] },
      });
      assert.equal(again, th);
      await until(() => !th.running, "the retry ends");
      assert.deepEqual(th.items.filter((x) => x.role === "user").at(-1).images, [ref]);
      assert.equal(lastUser(requests.at(-1)).content[1].image_url.url, `data:image/png;base64,${b64(img)}`);
      assert.deepEqual(fs.readdirSync(path.join(imagesDirOf(file), th.id)), [`${ref.id}.png`], "a retry keeps no copy");
      const gone = await ops.table.ask({
        q,
        body: { thread: th.id, ask: "see", am: "vision", keep: ["eeeeeeeeeeeeeeee"] },
      });
      assert.equal(gone.status, 404);

      const page = await ops.table.view({ q: new URLSearchParams("view=ai") });
      assert.deepEqual(page.body.aiMeta.imageModels, ["vision"]);
      assert.deepEqual(page.body.data.imageModels, ["vision"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

test("images sent while the turn waits for a card are refused when the waiting turn's model does not read them, whatever model the page names", () =>
  withLang("en", async () => {
    const store = new AiStore();
    const issue = {
      id: "w1",
      type: "function",
      function: { name: "manage_gateway_key", arguments: JSON.stringify({ action: "issue", ttl: "1h", name: "ci" }) },
    };
    const { magpie } = recording({ firstTools: [issue] });
    magpie.hasAdmin = true;
    const ops = opsOf(magpie, store);
    const q = new URLSearchParams();
    const { follow: th } = await ops.table.ask({ q, body: { ask: "issue a key for ci", am: "text" } });
    await until(() => store.serialize(th).waiting, "the turn waits for the card");

    // The page switched to a model that reads images, but the waiting turn goes on with the one it started with.
    const images = [{ name: "a.png", data: b64(png(2, 2)) }];
    const sent = await ops.table.ask({ q, body: { thread: th.id, ask: "look at this", am: "vision", images } });
    assert.equal(sent.status, 400);
    assert.equal(sent.body.code, "no_image_input");
    assert.match(sent.body.error, /^The reply waiting for your decision uses text, which can't read images/);
    assert.equal(th.items.filter((x) => x.role === "user").length, 1, "nothing was added to the thread");
    assert.equal(th.items.find((x) => x.role === "action").status, "pending", "the card still waits");
    await ops.table.stop({ q, body: { thread: th.id } });
    await until(() => !th.running, "the stopped turn ends");
  }));

test("images are refused when the turn stops waiting for its card while they are kept, as the new turn's model does not read them", () =>
  withLang("en", async () => {
    const store = new AiStore();
    const issue = {
      id: "w1",
      type: "function",
      function: { name: "manage_gateway_key", arguments: JSON.stringify({ action: "issue", ttl: "1h", name: "ci" }) },
    };
    const { magpie } = recording({ firstTools: [issue] });
    magpie.hasAdmin = true;
    const ops = opsOf(magpie, store);
    const q = new URLSearchParams();
    const { follow: th } = await ops.table.ask({ q, body: { ask: "issue a key for ci", am: "vision" } });
    await until(() => store.serialize(th).waiting, "the turn waits for the card");

    // The waiting turn's model reads images and the page's does not; the turn is stopped while the images are kept.
    let saved = [];
    const put = store.putImages.bind(store);
    store.putImages = async (...args) => {
      saved = await put(...args);
      stopTurn(th);
      await until(() => !th.running, "the stopped turn ends");
      return saved;
    };
    const images = [{ name: "a.png", data: b64(png(2, 2)) }];
    const sent = await ops.table.ask({ q, body: { thread: th.id, ask: "look at this", am: "text", images } });
    assert.deepEqual([sent.status, sent.body?.code], [400, "no_image_input"]);
    assert.equal(sent.body.error, "text can't read images. Pick a model that can, or remove the images.");
    assert.equal(th.running, false, "no turn started");
    assert.equal(th.items.filter((x) => x.role === "user").length, 1, "nothing was added to the thread");
    assert.equal(saved.length, 1);
    assert.equal(await store.images.read(th.id, saved[0]), null, "the refused message's image is not kept");
  }));

test("a retry that sends kept images again marks them as used before a model request reads them", () =>
  withLang("en", async () => {
    const dir = tmp();
    try {
      const file = path.join(dir, "ai-threads.json");
      const store = new AiStore(20, file);
      // The turn's own look at the model list waits, so no request reads the images before the check below.
      let release = () => {};
      const held = new Promise((r) => {
        release = r;
      });
      let calls = 0;
      const magpie = stubMagpie({
        models: async () => ["vision"],
        imageModels: () => (++calls === 1 ? Promise.resolve(["vision"]) : held.then(() => ["vision"])),
        chatStream: async () => ({ text: "Red.", toolCalls: [] }),
      });
      const th = store.create({ model: "vision" });
      const [ref] = await store.putImages(th, parseImages([{ name: "a.png", data: b64(png(2, 2)) }]));
      th.items.push({ role: "user", text: "see", images: [ref] });
      const at = path.join(imagesDirOf(file), th.id);
      const old = new Date(Date.now() - 3600_000);
      fs.utimesSync(at, old, old);

      const body = { thread: th.id, ask: "again", am: "vision", keep: [ref.id] };
      const { follow } = await opsOf(magpie, store).table.ask({ q: new URLSearchParams(), body });
      const marked = Date.now() - fs.statSync(at).mtimeMs < IMAGE_GRACE_MS;
      // The turn ends and its thread is written before the directory goes, whatever the checks find.
      release();
      await until(() => !th.running, "the turn ends");
      await store.flush();
      assert.equal(follow, th);
      assert.ok(marked, "the retry marked the images as used");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }));

test("an empty images list without text starts no thread", () =>
  withLang("en", async () => {
    const store = new AiStore();
    const ops = opsOf(recording().magpie, store);
    const sent = await ops.table.ask({ q: new URLSearchParams(), body: { images: [] } });
    assert.deepEqual([sent.status, sent.body?.code], [404, "no_thread"]);
    assert.equal(store.threads.size, 0);
  }));

test("over HTTP a message with images may be larger than other bodies, but only from a page that holds the token", async () => {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  const { magpie } = recording();
  const srv = createServer({ port, source: "test", ledger: ledgerOf([]), magpie, apiToken: "t".repeat(32) });
  await new Promise((r) => srv.listen(port, "127.0.0.1", r));
  const post = (token, body) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { host: "127.0.0.1", port, path: `/?format=ai-chat&token=${token}&lang=en`, method: "POST" },
        (res) => {
          let out = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (out += c));
          res.on("end", () => resolve({ status: res.statusCode, body: out }));
        },
      );
      r.on("error", reject);
      r.end(JSON.stringify(body));
    });
  try {
    const noise = png(160, 160, { noise: true });
    assert.ok(noise.length > 65536);
    const body = { ask: "what is this?", am: "vision", images: [{ name: "noise.png", data: b64(noise) }] };
    const sent = await post("t".repeat(32), body);
    assert.equal(sent.status, 200);
    assert.match(sent.body, /event: done/);
    // The service stops reading at 64 KB: the answer says so, or the cut connection is all the sender sees.
    const stranger = await post("x".repeat(32), body).catch((e) => ({ status: 0, body: e.code }));
    if (stranger.status) assert.deepEqual([stranger.status, /Request body too large/.test(stranger.body)], [400, true]);
    else assert.match(stranger.body, /^(ECONNRESET|EPIPE)$/);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});
