import { expect } from "e2e";

import { run } from "./shell.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "The comparison picker distinguishes colliding local and remote branch names",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo");
    const git = (...args: string[]) => runPromise(run("git", args, { cwd: project }));
    await git("remote", "add", "origin", ".");
    await git("branch", "origin/topic");
    await git("rm", "README.md");
    await git("config", "user.name", "Scenario");
    await git("config", "user.email", "scenario@example.invalid");
    await git("commit", "-m", "Remove README");
    await git("update-ref", "refs/remotes/origin/topic", "HEAD");

    await t3.open("/");
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Diff", { exact: true }).tap();
    const picker = screen.getByRole("combobox", /^Change comparison target/);
    await picker.tap();

    const options = screen.getByRole("option", /origin\/topic/);
    await options.first().waitFor();
    await app.screenshot("colliding-comparison-refs");
    await expect(options).toHaveCount(2);
    await expect(options.getByRole("img", "Remote only")).toHaveCount(1);

    await options.first().tap();
    await screen.getByRole("combobox", /Currently refs\/heads\/origin\/topic$/).waitFor();
    await screen.getByText("README.md", { exact: true }).first().waitFor();
    await picker.tap();
    await options.last().tap();
    await screen.getByRole("combobox", /Currently origin\/topic$/).waitFor();
    await screen.getByText("No net changes in this selection.", { exact: true }).waitFor();
  },
);
