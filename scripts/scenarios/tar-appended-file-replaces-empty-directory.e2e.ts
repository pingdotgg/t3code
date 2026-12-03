// @effect-diagnostics nodeBuiltinImport:off -- The scenario builds the archive with the system tar.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "An appended TAR file replaces the empty directory of the same name",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "appended-tar-"));
    const bytes = (() => {
      try {
        const report = NodePath.join(temp, "report");
        NodeFS.mkdirSync(report);
        NodeChildProcess.execFileSync("tar", ["-cf", "backup.tar", "report"], { cwd: temp });
        NodeFS.rmdirSync(report);
        NodeFS.writeFileSync(report, "Latest report\n");
        NodeChildProcess.execFileSync("tar", ["-rf", "backup.tar", "report"], { cwd: temp });
        return NodeFS.readFileSync(NodePath.join(temp, "backup.tar"));
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    })();
    await t3.project("demo", { "backup.tar": bytes });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();

    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("backup.tar");
    await screen.getByRole("option", "backup.tar", { exact: false }).tap();
    const listing = screen.getByRole("table", "Archive entries");
    await listing.waitFor();
    const hideExplorer = screen.getByRole("button", "Hide file explorer");
    if (await hideExplorer.isVisible()) await hideExplorer.tap();
    await app.screenshot("archive-entries");
    expect(await listing.getByRole("button", "report", { exact: true }).count()).toBe(1);
  },
);
