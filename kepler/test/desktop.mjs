// Pass KEPLER_BUNDLE pointing at opt/kepler extracted from a Linux package.
// Capture only an open-event count. Never print, persist or redeem the pairing token.
import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeUtil from "node:util";
import * as NodeTimersPromises from "node:timers/promises";

NodeTest.test(
  "installed launcher opens twice, serves Kepler locally and stops",
  {
    skip: !process.env.KEPLER_BUNDLE,
    timeout: 120000,
  },
  async () => {
    const base = NodePath.resolve(process.env.KEPLER_BUNDLE);
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kepler-launcher-"));
    const file = NodePath.join(home, "opens");
    const env = { ...process.env, KEPLER_HOME: home, PATH: home + ":" + process.env.PATH };
    const command = NodePath.join(base, "node");
    const launcher = NodePath.join(base, "kepler/chat.mjs");
    const opts = { env, cwd: home, timeout: 90000 };
    const exec = NodeUtil.promisify(NodeChildProcess.execFile);
    NodeFS.writeFileSync(
      NodePath.join(home, "xdg-open"),
      '#!/bin/sh\ncase "$1" in http://127.0.0.1:4467/pair#token=?*) echo open >> "$KEPLER_HOME/opens" ;; *) exit 1 ;; esac\n',
      { mode: 0o700 },
    );
    const child = NodeChildProcess.spawn(command, [launcher, "--desktop"], {
      ...opts,
      stdio: "ignore",
    });
    const exit = NodeEvents.once(child, "exit");
    try {
      for (let i = 0; i < 240 && !NodeFS.existsSync(file) && child.exitCode === null; i++)
        await NodeTimersPromises.setTimeout(250);
      NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "open\n");
      const page = await fetch("http://127.0.0.1:4467/", { signal: AbortSignal.timeout(5000) });
      NodeAssert.equal(page.status, 200);
      NodeAssert.match(await page.text(), /<title>Kepler(?: \(Beta\))?<\/title>/u);
      NodeAssert.ok(NodeFS.existsSync(NodePath.join(home, "Research")));
      await exec(command, [launcher, "--desktop"], opts);
      NodeAssert.equal(NodeFS.readFileSync(file, "utf8"), "open\nopen\n");
      await exec(command, [launcher, "--stop"], opts);
      for (let i = 0; i < 48 && child.exitCode === null; i++)
        await NodeTimersPromises.setTimeout(250);
      NodeAssert.equal(child.exitCode, 0);
    } finally {
      if (child.exitCode === null) child.kill();
      await exit;
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);
