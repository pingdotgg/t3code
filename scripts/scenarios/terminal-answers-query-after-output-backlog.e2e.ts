/// <reference lib="dom" />
import { ThreadId } from "@dume/contracts/baseSchemas";
import { DEFAULT_TERMINAL_ID } from "@dume/contracts/terminal";
import { expect } from "e2e";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Stream from "effect/Stream";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

const PROBE = String.raw`import { writeFileSync } from "node:fs";
const block = "Build output ".padEnd(72, ".").concat("\n").repeat(2048);
let input = "";
let receivedPosition = false;
function flood(blocks) {
  if (blocks > 0) process.stdout.write(block, () => flood(blocks - 1));
  else process.stdout.write("\x1b[6n\r\nWaiting for cursor position...\r\n");
}
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
  const data = chunk.toString();
  if (data === "b") {
    flood(80);
    return;
  }
  if (data === "s") {
    process.stdout.write("\x1b]11;?\x1b\\");
    return;
  }
  input += data;
  if (/\x1b\[\d+;\d+R/.test(input)) receivedPosition = true;
  if (input.includes("\x1b]11;rgb:")) {
    const result = receivedPosition ? "Cursor reply received" : "Still waiting for cursor reply";
    process.stdout.write("\r\n" + result + "\r\n", () => {
      writeFileSync(new URL("result", import.meta.url), result);
    });
  }
});
process.stdout.write("Press b to run the build\r\n");
`;

test(
  "A terminal program gets its cursor reply after a stalled connection catches up",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const cwd = await dume.project("demo", { "probe.mjs": PROBE });
    const thread = await dume.thread({
      project: cwd,
      title: "Terminal output",
      messages: ["hello"],
    });
    const terminal = { threadId: ThreadId.make(thread.threadId), terminalId: DEFAULT_TERMINAL_ID };
    const connect = rpcClient(DUME_HOME, app.baseUrl ?? "");
    await runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const shell = `${cwd}/probe-shell`;
        yield* fs.writeFileString(
          shell,
          `#!/bin/sh\nexec '${process.execPath}' '${cwd}/probe.mjs'\n`,
        );
        yield* fs.chmod(shell, 0o755);
        const client = yield* connect;
        yield* client["terminal.open"]({ ...terminal, cwd, env: { DUME_TERMINAL_SHELL: shell } });
      }).pipe(Effect.scoped),
    );

    await browser.addInitScript(() => {
      const send = WebSocket.prototype.send;
      const terminalRequests = new WeakMap<WebSocket, Set<string>>();
      WebSocket.prototype.send = function (data) {
        if (typeof data !== "string") return send.call(this, data);
        const envelopes = [JSON.parse(data)].flat();
        const requests = terminalRequests.get(this) ?? new Set<string>();
        terminalRequests.set(this, requests);
        for (const request of envelopes) {
          if (request?.tag === "terminal.attach") requests.add(String(request.id));
        }
        const pass = [];
        for (const request of envelopes) {
          if (
            request?._tag === "Ack" &&
            requests.has(String(request.requestId)) &&
            document.documentElement.dataset.pauseTerminalAcks === "yes"
          ) {
            window.addEventListener(
              "resume-terminal-acks",
              () => send.call(this, JSON.stringify(request)),
              { once: true },
            );
          } else {
            pass.push(request);
          }
        }
        if (pass.length === envelopes.length) send.call(this, data);
        else if (pass.length > 0) send.call(this, JSON.stringify(pass));
      };
    });

    await dume.open(thread);
    // Opens the probe's terminal; the drawer toggle can race the terminal list and start a shell.
    await screen.getByRole("button", "1 terminal process running. Open terminal").tap();
    const input = screen.getByLabel("Terminal input");
    const terminalText = async () => {
      await browser.evaluate(() => {
        delete document.body.dataset.terminalCopy;
        window.addEventListener(
          "copy",
          (event) => {
            document.body.dataset.terminalCopy = event.clipboardData?.getData("text/plain") ?? "";
          },
          { once: true },
        );
        return null;
      });
      await input.focus();
      await browser.keyboard.press("Control+Shift+A");
      await browser.keyboard.press("Control+Shift+C");
      return browser.evaluate(() => document.body.dataset.terminalCopy ?? "");
    };
    await expect.poll(terminalText).toContain("Press b to run the build");
    await browser.evaluate(() => {
      document.documentElement.dataset.pauseTerminalAcks = "yes";
      return null;
    });
    await runPromise(
      Effect.gen(function* () {
        const client = yield* connect;
        const attached = yield* Deferred.make<void>();
        const reachedQuery = client["terminal.observe"]({
          ...terminal,
          maxHistoryBytes: 8192,
        }).pipe(
          Stream.tap((event) =>
            event.type === "snapshot" ? Deferred.succeed(attached, undefined) : Effect.void,
          ),
          // This observer can fall behind during the flood too and catch up from a snapshot.
          Stream.filter((event) =>
            (event.type === "output"
              ? event.data
              : event.type === "snapshot"
                ? event.snapshot.history
                : ""
            ).includes("Waiting for cursor position"),
          ),
          Stream.runHead,
        );
        yield* Effect.all(
          [
            reachedQuery,
            Deferred.await(attached).pipe(
              Effect.andThen(client["terminal.write"]({ ...terminal, data: "b" })),
            ),
          ],
          { concurrency: "unbounded" },
        );
      }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
    );
    await browser.evaluate(() => {
      delete document.documentElement.dataset.pauseTerminalAcks;
      window.dispatchEvent(new Event("resume-terminal-acks"));
      return null;
    });
    await expect.poll(terminalText).toContain("Waiting for cursor position");
    await browser.keyboard.type("s");

    const result = () =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.readFileString(`${cwd}/result`)).pipe(
          Effect.orElseSucceed(() => ""),
        ),
      );
    await expect.poll(result).not.toBe("");
    await app.screenshot("terminal-after-output-catches-up");
    expect(await result()).toBe("Cursor reply received");
  },
);
