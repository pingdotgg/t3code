// oxlint-disable effecttsgo/node-builtin-import -- The scenario stages a local ACP executable.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const PICTURES = [
  { name: "red", rgb: [220, 38, 38] },
  { name: "green", rgb: [22, 163, 74] },
  { name: "blue", rgb: [37, 99, 235] },
] as const;

function solidPng(rgb: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(NodeZlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.from([0, 0, 1, 64, 0, 0, 0, 180, 8, 2, 0, 0, 0]);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(320 * 3, Buffer.from(rgb))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", NodeZlib.deflateSync(Buffer.concat(Array.from({ length: 180 }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Like an agent that takes a screenshot to the same path after each change and reads it. It
// rewrites the file only once the test has seen its message about the last picture, which the
// server handles after that picture's Read.
const acp = (path: string, signals: string) => `
import { existsSync, watch, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const sessionId = "reread-image";
const path = ${JSON.stringify(path)};
const signals = ${JSON.stringify(signals)};
const waitFor = (signal) =>
  new Promise((resolve) => {
    const watcher = watch(signals, (_event, name) => {
      if (name !== signal) return;
      watcher.close();
      resolve();
    });
    if (existsSync(signals + "/" + signal)) {
      watcher.close();
      resolve();
    }
  });
const pictures = ${JSON.stringify(PICTURES.map(({ name, rgb }) => ({ name, png: solidPng(rgb).toString("base64") })))};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const update = (value) => send({ method: "session/update", params: { sessionId, update: value } });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id === undefined) continue;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    for (const { name, png } of pictures) {
      writeFileSync(path, Buffer.from(png, "base64"));
      update({ sessionUpdate: "tool_call", toolCallId: name, kind: "read", title: "Read", status: "in_progress", rawInput: { path } });
      update({ sessionUpdate: "tool_call_update", toolCallId: name, status: "completed", content: [{ type: "content", content: { type: "text", text: "Read image" } }] });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "This one is " + name + "." } });
      await waitFor(name);
    }
    send({ id, result: { stopReason: "end_turn" } });
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
`;

test(
  "Each Read of a rewritten image keeps showing the picture it read",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("demo");
    const script = NodePath.join(project, "reread-acp.mjs");
    const settingsPath = NodePath.join(T3_HOME, "userdata/settings.json");
    const originalSettings = await NodeFSP.readFile(settingsPath, "utf8");
    const settings = JSON.parse(originalSettings);
    const signals = await NodeFSP.mkdtemp(NodePath.join(T3_HOME, "reread-"));
    await NodeFSP.writeFile(script, acp(NodePath.join(project, "shot.png"), signals));
    settings.providerInstances["reread-agent"] = {
      driver: "acpRegistry",
      displayName: "Reread agent",
      enabled: true,
      config: { source: "local", commandPath: process.execPath, commandArgs: [script] },
    };
    try {
      await NodeFSP.writeFile(settingsPath, JSON.stringify(settings));
      // The settings watcher registers the agent asynchronously; start once the server lists it.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) =>
              (event.type === "snapshot"
                ? event.config.providers
                : event.type === "providerStatuses"
                  ? event.payload.providers
                  : []
              ).some((provider) => provider.instanceId === "reread-agent"),
            ),
            Stream.runHead,
          );
        }).pipe(Effect.scoped),
      );
      const { cli } = makeState(T3_HOME);
      const started = await runPromise(
        cli([
          "thread",
          "start",
          project,
          "Try three colors and look at each one",
          "--title",
          "Three colors",
          "--provider",
          "reread-agent",
          "--model",
          "default",
          "--json",
        ]),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };

      await t3.open({ threadId });
      for (const { name } of PICTURES) {
        await screen
          .getByText(`This one is ${name}.`, { exact: true })
          .waitFor({ timeout: 60_000 });
        await NodeFSP.writeFile(NodePath.join(signals, name), "");
      }
      const worked = screen.getByRole("button", "Worked for", { exact: false });
      await worked.waitFor({ timeout: 30_000 });
      // Pictures already on the page would hide a rewritten file, so look at the thread afresh.
      await t3.open({ threadId });
      await worked.tap();
      const pictures = browser.locator("[data-image-gallery] img");
      await expect(pictures).toHaveCount(PICTURES.length);
      const colors = await browser.evaluate(async () => {
        const images = [...document.querySelectorAll<HTMLImageElement>("[data-image-gallery] img")];
        return Promise.all(
          images.map(async (image) => {
            await image.decode();
            const context = new OffscreenCanvas(1, 1).getContext("2d")!;
            context.drawImage(image, 0, 0);
            return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
          }),
        );
      });
      await app.screenshot("three-reads");
      expect(colors).toEqual(PICTURES.map(({ rgb }) => [...rgb]));
    } finally {
      await NodeFSP.writeFile(settingsPath, originalSettings);
    }
  },
);
