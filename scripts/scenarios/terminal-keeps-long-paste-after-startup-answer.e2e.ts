import { ThreadId } from "@dume/contracts/baseSchemas";
import { DEFAULT_TERMINAL_ID } from "@dume/contracts/terminal";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";

import { DUME_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./dume.ts";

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
    } else if (line === "marker") {
      writeFileSync(file("marker"), line);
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
  async ({ dume, app, browser, screen }) => {
    const cwd = await dume.project("demo", { "startup.mjs": PROBE });
    const thread = await dume.thread({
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
      rpcClient(DUME_HOME, app.baseUrl ?? "").pipe(
        Effect.flatMap((client) =>
          client["terminal.open"]({
            threadId,
            terminalId: DEFAULT_TERMINAL_ID,
            cwd,
            env: { DUME_TERMINAL_SHELL: shell },
          }),
        ),
        Effect.scoped,
      ),
    );
    await expect.poll(() => read("ready")).toBe("ready");
    await dume.open(thread);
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

    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(DUME_HOME, app.baseUrl ?? "");
        const target = { threadId, terminalId: DEFAULT_TERMINAL_ID };
        const long = yield* client["terminal.write"]({ ...target, data: `${LINE}\r` }).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        // Short input is never held, so once the marker is read the server has handled the long
        // line: written while the shell still reads whole lines, or held until it reads raw.
        yield* client["terminal.write"]({ ...target, data: "marker\r" });
        yield* Effect.promise(() => expect.poll(() => read("marker")).toBe("marker"));
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(`${cwd}/enable-line-editor`, "ready");
        yield* Fiber.join(long);
      }).pipe(Effect.scoped),
    );
    await expect.poll(() => read("received")).not.toBe("");
    await app.screenshot("paste-after-startup-prompt");
    expect(await read("received")).toBe(String(LINE.length));
  },
);
