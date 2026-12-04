/// <reference lib="dom" />
import { DEFAULT_TERMINAL_ID, ThreadId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const PROBE = String.raw`import { watchFile, writeFileSync } from "node:fs";
const file = (name) => new URL(name, import.meta.url);
let pending = "";
let answered = false;
process.stdin.on("data", (chunk) => {
  pending += chunk.toString();
  let end;
  while ((end = pending.search(/[\r\n]/)) >= 0) {
    const line = pending.slice(0, end);
    pending = pending.slice(end + 1);
    if (!answered) {
      answered = true;
      writeFileSync(file("answer"), line);
      process.stdout.write("\r\nStarting line editor...\r\n");
    } else if (line.startsWith("echo ")) {
      writeFileSync(file("received"), String(line.length));
      process.stdout.write("\r\nReceived " + line.length + " characters\r\n");
    }
  }
});
process.stdout.write("Continue startup? [y/n] ");
writeFileSync(file("ready"), "ready");
watchFile(file("enable-line-editor"), { interval: 50 }, (current) => {
  if (current.size === 0) return;
  process.stdin.setRawMode(true);
  process.stdout.write("\r\nLine editor ready\r\n");
});
`;

const LINE = `echo ${"x".repeat(5_000)}`;

test(
  "A long paste stays intact after answering a startup prompt",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const cwd = await t3.project("demo", { "startup.mjs": PROBE });
    const thread = await t3.thread({
      project: cwd,
      title: "Slow shell startup",
      messages: ["hello"],
    });
    const threadId = ThreadId.make(thread.threadId);
    const withFs = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, use));
    const read = (name: string) =>
      withFs((fs) => fs.readFileString(`${cwd}/${name}`).pipe(Effect.orElseSucceed(() => "")));
    const shell = `${cwd}/startup-shell`;
    await withFs((fs) =>
      fs
        .writeFileString(
          shell,
          `#!/bin/sh\nstty icanon -echo\nexec '${process.execPath}' '${cwd}/startup.mjs'\n`,
        )
        .pipe(Effect.andThen(fs.chmod(shell, 0o755))),
    );
    await runPromise(
      rpcClient(T3_HOME, app.baseUrl ?? "").pipe(
        Effect.flatMap((client) =>
          client["terminal.open"]({
            threadId,
            terminalId: DEFAULT_TERMINAL_ID,
            cwd,
            env: { T3CODE_TERMINAL_SHELL: shell },
          }),
        ),
        Effect.scoped,
      ),
    );
    await expect.poll(() => read("ready")).toBe("ready");
    await t3.open(thread);
    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = screen.getByLabel("Terminal input");
    await expect
      .poll(async () => {
        await input.focus();
        await browser.keyboard.type("y");
        await browser.keyboard.press("Enter");
        return read("answer");
      })
      .toBe("y");

    await browser.evaluate((text) => {
      const input = document.querySelector('[aria-label="Terminal input"]');
      if (!input) throw new Error("no terminal input");
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      input.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
      return null;
    }, `${LINE}\n`);
    // The startup program can still read a complete canonical line before its line editor is ready.
    // Let it do that if bytes arrive early, then allow startup to finish in either case.
    try {
      await expect.poll(() => read("received"), { timeout: 5_000 }).not.toBe("");
    } catch {
      // While the terminal queues the paste, the startup program has no line to read.
    }
    await withFs((fs) => fs.writeFileString(`${cwd}/enable-line-editor`, "ready"));
    await expect.poll(() => read("received")).not.toBe("");
    await app.screenshot("paste-after-startup-prompt");
    expect(await read("received")).toBe(String(LINE.length));
  },
);
