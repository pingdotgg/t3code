// oxlint-disable effecttsgo/node-builtin-import -- The test writes a stub worker script to disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, it } from "@effect/vitest";

import { makeWindowsFolderOpener } from "./windowsShellOpen.ts";

const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "dume-shell-open-"));
afterAll(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

// Stands in for the `__shell-open` worker: "stall" blocks it like a hung shell handler,
// "crash" ends it, anything else opens.
const workerPath = NodePath.join(directory, "worker.cjs");
NodeFS.writeFileSync(
  workerPath,
  `process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, path } = JSON.parse(line);
  if (path === "stall") for (;;) {}
  if (path === "crash") process.exit(1);
  process.stdout.write(JSON.stringify({ id, opened: true }) + "\\n");
});`,
);
const worker = { command: process.execPath, args: [workerPath], environment: process.env };

it("leaves the first open to the caller's fallback while the worker starts", async () => {
  const opener = makeWindowsFolderOpener(worker, 5_000);
  try {
    assert.equal(await opener.open("C:\\project"), "failed");
    assert.isTrue(await opener.warm());
    assert.equal(await opener.open("C:\\project"), "opened");
  } finally {
    opener.close();
  }
});

it("times out a stalled open and starts a new worker for the next one", async () => {
  const opener = makeWindowsFolderOpener(worker, 1_000);
  try {
    assert.isTrue(await opener.warm());
    assert.equal(await opener.open("stall"), "timed-out");
    assert.isTrue(await opener.warm());
    assert.equal(await opener.open("C:\\project"), "opened");
  } finally {
    opener.close();
  }
});

it("reports a worker that ends so the caller can fall back", async () => {
  const opener = makeWindowsFolderOpener(worker, 5_000);
  try {
    assert.isTrue(await opener.warm());
    assert.equal(await opener.open("crash"), "failed");
    assert.isTrue(await opener.warm());
    assert.equal(await opener.open("C:\\project"), "opened");
  } finally {
    opener.close();
  }
});

it("stops starting a worker that ends before it is ready", async () => {
  const broken = NodePath.join(directory, "broken.cjs");
  NodeFS.writeFileSync(broken, "process.exit(1);");
  const opener = makeWindowsFolderOpener({ ...worker, args: [broken] });
  try {
    assert.isFalse(await opener.warm());
    assert.equal(await opener.open("C:\\project"), "failed");
    assert.isFalse(await opener.warm());
  } finally {
    opener.close();
  }
});
