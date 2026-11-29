/// <reference lib="dom" />
// The DOM lib types the function this scenario runs in the page.
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { runPromise, test, WEB } from "./t3.ts";

// `grep -nH name ./package.json` names the file relative to the folder it ran in.
const match = (name: string) => `./package.json:2:  "name": "${name}"`;
const EDITOR_ARGS = `${T3_HOME}/editor-args.txt`;

const hostPath = (...segments: ReadonlyArray<string>) =>
  runPromise(Effect.map(Path.Path, (path) => path.join(...segments)));

/** The file's lines, or none while it does not exist. */
const readLines = (file: string) =>
  runPromise(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      if (!(yield* fs.exists(file))) return [];
      return (yield* fs.readFileString(file)).trim().split("\n");
    }),
  );

test(
  "Ctrl+click on a relative path opens the file in the folder the shell printed it from",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(EDITOR_ARGS, { force: true })),
    );
    const project = await t3.project("demo", {
      "package.json": '{\n  "name": "launch-dir"\n}\n',
      "sub/package.json": '{\n  "name": "shell-dir"\n}\n',
      // Enough rows that the middle of the terminal shows a match, whatever its height.
      "matches.log": `${match("launch-dir")}\n`.repeat(200),
      "sub/matches.log": `${match("shell-dir")}\n`.repeat(200),
    });
    const thread = await t3.thread({ project, title: "Search", messages: ["Find the name"] });
    await t3.open(thread);

    await screen.getByRole("button", "Toggle terminal drawer").tap();
    const input = screen.getByRole("textbox", "Terminal input");
    // The input mounts before fonts and WASM finish loading and its handlers are installed.
    await expect(input).toHaveAttribute("data-workspace-focus-default", "");
    await input.focus();
    // The terminal draws on a canvas, so point at the first cells of a row near its middle.
    // A second press on the same cells would select the word instead.
    const ctrlClickRow = async (offset: number) => {
      const canvas = await browser.evaluate(() => {
        const box = document
          .querySelector('[aria-label="Terminal input"]')
          ?.parentElement?.querySelector("canvas")
          ?.getBoundingClientRect();
        return box ? { x: box.x, y: box.y, width: box.width, height: box.height } : null;
      });
      if (!canvas) throw new Error("The terminal canvas is not on the page.");
      await browser.mouse.move(canvas.x + 16, canvas.y + canvas.height / 2 + offset);
      await browser.keyboard.down("Control");
      await browser.mouse.down();
      await browser.mouse.up();
      await browser.keyboard.up("Control");
    };
    const run = async (command: string, done: string) => {
      await browser.keyboard.type(`${command}; echo done > ${project}/${done}\n`);
      await expect.poll(() => readLines(`${project}/${done}`), { timeout: 30_000 }).not.toEqual([]);
    };

    // Matches printed before `cd` stay on screen and still belong to the launch folder.
    await run("cat matches.log", "cat.done");
    await run("cd sub", "cd.done");
    await ctrlClickRow(0);
    await app.screenshot("printed-before-cd");
    await expect
      .poll(() => readLines(EDITOR_ARGS), { timeout: 15_000 })
      .toEqual(["--classic", "--goto", `${await hostPath(project, "package.json")}:2`]);

    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(EDITOR_ARGS, { force: true })),
    );
    await run("cat matches.log", "cat-sub.done");
    await ctrlClickRow(40);
    await app.screenshot("printed-after-cd");
    await expect
      .poll(() => readLines(EDITOR_ARGS), { timeout: 15_000 })
      .toEqual(["--classic", "--goto", `${await hostPath(project, "sub", "package.json")}:2`]);
  },
);
