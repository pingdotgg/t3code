/// <reference lib="dom" />
import { DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const PROBE = String.raw`import { writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
const file = (name) => new URL(name, import.meta.url);
const query = "\x1b[6n";
let data = "";
let firstQueryStarted = false;
let burstStarted = false;
let answered = false;
let secondQuery = false;
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  data += chunk.toString();
  if (data.includes("f") && !firstQueryStarted) {
    firstQueryStarted = true;
    process.stdout.write(query);
  }
  if (data.includes("s") && !burstStarted) {
    burstStarted = true;
    void burst();
  }
  if (!/\x1b\[\d+;\d+R/.test(data)) return;
  data = data.replace(/\x1b\[\d+;\d+R/, "");
  if (secondQuery) {
    answered = true;
    writeFileSync(file("answer"), "reply received");
    process.stdout.write("\r\nReply received\r\n");
  } else {
    writeFileSync(file("first-ready"), "ready");
  }
});
async function burst() {
  // Fill the stalled viewer's queue without drawing new glyphs.
  const block = "\x7f".repeat(32 * 1024);
  for (let i = 0; i < 288; i++) {
    await new Promise((resolve) => process.stdout.write(block, resolve));
    await setTimeout(10);
  }
  secondQuery = true;
  writeFileSync(file("second-query"), "ready");
  process.stdout.write("\r\nWaiting for cursor position...\r\n" + query);
  await setTimeout(4_000);
  if (!answered) {
    writeFileSync(file("answer"), "no reply");
    process.stdout.write("\r\nNo cursor-position reply received\r\n");
  }
}
process.stdout.write("Press f to query cursor position\r\n");
`;

test(
  "A live viewer answers terminal queries while another viewer is stalled",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const cwd = await t3.project("demo", { "query-probe.mjs": PROBE });
    const thread = await t3.thread({ project: cwd, title: "Shared terminal", messages: ["hello"] });
    const withFs = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, use));
    const read = (name: string) =>
      withFs((fs) => fs.readFileString(`${cwd}/${name}`).pipe(Effect.orElseSucceed(() => "")));
    const shell = `${cwd}/query-shell`;
    await withFs((fs) =>
      fs
        .writeFileString(shell, `#!/bin/sh\nexec '${process.execPath}' '${cwd}/query-probe.mjs'\n`)
        .pipe(Effect.andThen(fs.chmod(shell, 0o755))),
    );
    await runPromise(
      rpcClient(T3_HOME, app.baseUrl ?? "").pipe(
        Effect.flatMap((client) =>
          client["terminal.open"]({
            threadId: ThreadId.make(thread.threadId),
            terminalId: DEFAULT_TERMINAL_ID,
            cwd,
            env: { T3CODE_TERMINAL_SHELL: shell },
          }),
        ),
        Effect.scoped,
      ),
    );
    await browser.addInitScript(() => {
      const stalledViewer = window === window.top;
      const NativeWebSocket = window.WebSocket;
      window.WebSocket = class extends NativeWebSocket {
        private attachRequestId: string | undefined;
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          this.addEventListener("message", (event) => {
            if (
              !stalledViewer ||
              document.documentElement.dataset.stallTerminal !== "true" ||
              typeof event.data !== "string"
            )
              return;
            const chunks = [JSON.parse(event.data)].flat();
            if (
              chunks.some(
                (message) =>
                  message._tag === "Chunk" && String(message.requestId) === this.attachRequestId,
              )
            ) {
              event.stopImmediatePropagation();
            }
          });
        }
        override send(data: Parameters<WebSocket["send"]>[0]) {
          if (typeof data === "string") {
            const messages = [JSON.parse(data)].flat();
            const attach = messages.find((message) => message.tag === "terminal.attach");
            if (attach) this.attachRequestId = String(attach.id);
            if (
              !stalledViewer &&
              messages.some(
                (message) =>
                  message.tag === "terminal.write" &&
                  message.payload?.reply === true &&
                  /\x1b\[\d+;\d+R/.test(message.payload.data),
              )
            ) {
              document.documentElement.dataset.cursorReplySent = "true";
            }
          }
          super.send(data);
        }
      };
    });

    await t3.open(thread);
    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const first = screen.getByLabel("Terminal input");
    await expect
      .poll(async () => {
        await first.focus();
        await browser.keyboard.type("f");
        return read("first-ready");
      })
      .toBe("ready");
    await browser.evaluate(() => {
      document.documentElement.dataset.stallTerminal = "true";
      const frame = document.createElement("iframe");
      frame.id = "live-viewer";
      frame.src = location.pathname;
      frame.style.cssText =
        "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647";
      document.body.append(frame);
      return null;
    });

    const live = browser.frameLocator("#live-viewer");
    const toggle = live.getByRole("button", "Toggle terminal drawer");
    await toggle.waitFor();
    if ((await toggle.getAttribute("aria-pressed")) !== "true") await toggle.tap();
    const second = live.getByLabel("Terminal input");
    await second.waitFor();
    await expect
      .poll(async () => {
        await second.focus();
        await browser.keyboard.type("s");
        return read("second-query");
      })
      .toBe("ready");
    await live.locator("html[data-cursor-reply-sent]").waitFor({ state: "attached" });
    await expect.poll(() => read("answer")).not.toBe("");
    await app.screenshot("terminal-query-with-one-stalled-viewer");
    expect(await read("answer")).toBe("reply received");
  },
);
