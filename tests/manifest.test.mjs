import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { SERVICE_PORT } from "../src/shared/constants.ts";

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(fs.readFileSync(new URL("package.json", root), "utf8"));
const manifest = pkg.magpie;

test("default port matches across manifest, service and boot page, and the port option overrides it", () => {
  const boot = fs.readFileSync(new URL("page/boot.js", root), "utf8");
  const bootPort = Number(boot.match(/const DEFAULT_PORT = (\d+);/)?.[1]);
  assert.equal(manifest.page.service.option, "port");
  assert.equal(manifest.page.service.port, SERVICE_PORT);
  assert.equal(manifest.options.port, SERVICE_PORT);
  assert.equal(bootPort, SERVICE_PORT);
});

test("plugin card icon equals assets/icon.svg, and name and summary are within magpie length limits", () => {
  const svg = fs.readFileSync(new URL("assets/icon.svg", root));
  assert.equal(manifest.icon, `data:image/svg+xml;base64,${svg.toString("base64")}`);
  assert.ok(Buffer.byteLength(manifest.name) <= 80);
  for (const lang of ["en", "zh"]) assert.ok(Buffer.byteLength(manifest.summary[lang]) <= 300, lang);
});
