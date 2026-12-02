import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Committing one file keeps the excluded file's staged version",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", { "later.txt": "original\n" });
    const git = async (...args: string[]) =>
      (await runPromise(run("git", args, { cwd: project }))).stdout.trimEnd();
    await git("checkout", "-b", "feature/partial");
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    const input = { project, title: "Partial commit", messages: ["Start"] };
    const thread = await t3.thread({ ...input, model: "default" }).catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay."))
        throw error;
      return t3.thread(input);
    });
    const laterFile = `${project}/later.txt`;
    const write = (file: string, text: string) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, (fs) => fs.writeFileString(file, text)));
    await write(laterFile, "for the next commit\n");
    await git("add", "later.txt");
    await write(laterFile, "still editing\n");
    await write(`${project}/include.txt`, "ready\n");

    await t3.open(thread);
    await screen.getByRole("button", "Git action options").tap();
    await screen.getByRole("menuitem", "Commit", { exact: true }).tap();
    await screen.getByRole("button", "Edit", { exact: true }).tap();
    await screen.getByRole("checkbox", "Include later.txt").tap();
    await screen.getByRole("button", "Open later.txt in editor").getByText("Excluded").waitFor();
    await screen.getByPlaceholder("Leave empty to auto-generate").fill("Commit include.txt");
    await app.screenshot("selected-files");
    await screen.getByRole("button", "Commit", { exact: true }).tap();

    await expect.poll(() => git("log", "-1", "--format=%s")).toBe("Commit include.txt");
    expect(await git("diff-tree", "--no-commit-id", "-r", "--name-only", "HEAD")).toBe(
      "include.txt",
    );
    expect(await git("show", ":later.txt")).toBe("for the next commit");
    expect(await git("status", "--porcelain", "--", "later.txt")).toBe("MM later.txt");
  },
);
