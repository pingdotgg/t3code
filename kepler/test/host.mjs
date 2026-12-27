import * as NodeTest from "node:test";
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeEvents from "node:events";
import { bridge } from "../agents.mjs";

NodeTest.test(
  "the fork runs two fixture readers in separate supervised threads",
  { timeout: 110000 },
  async () => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kepler-host-test-"));
    const provider = {
      driver: "acpRegistry",
      enabled: true,
      config: {
        source: "local",
        commandPath: process.execPath,
        commandArgs: [NodePath.join(import.meta.dirname, "reader.mjs")],
      },
    };
    NodeFS.mkdirSync(NodePath.join(home, "host/userdata"), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(home, "host/userdata/settings.json"),
      JSON.stringify({
        providerInstances: { fakeA: provider, fakeB: provider },
        workflowsEnabled: true,
        telemetryTier: "off",
        defaultRuntimeMode: "approval-required",
      }),
    );
    const host = bridge(home);
    let child;
    try {
      child = await host.start();
      NodeAssert.ok((await host.pair()).includes("http://127.0.0.1:4467/pair#token="));
      const providers = await host.providers();
      for (const id of ["fakeA", "fakeB"]) {
        const reader = providers.find((p) => p.instanceId === id);
        NodeAssert.equal(reader.blocked, "");
        NodeAssert.ok(reader.models.some((m) => ["default", "mock"].includes(m.slug)));
        NodeAssert.equal(reader.auth, "unknown");
      }
      const run = {
        id: crypto.randomUUID(),
        revision: 1,
        routes: ["A", "B"].map((key) => ({
          role: "Reader " + key,
          instanceId: "fake" + key,
          model: "mock",
        })),
      };
      Object.assign(
        run,
        await host.launch({ question: "What?", sources: [{ text: "synthetic" }] }, run),
      );
      for (let i = 0; i < 10; i++) {
        Object.assign(run, await host.inspect(run, false));
        if (!["running", "waiting", "queued"].includes(run.status)) break;
      }
      NodeAssert.equal(run.status, "completed");
      NodeAssert.equal(new Set(run.results.map((r) => r.threadId)).size, 2);
      NodeAssert.deepEqual(
        run.results.map((r) => r.quote),
        ["synthetic", "synthetic"],
      );
    } finally {
      if (child && child.exitCode === null) {
        const exited = NodeEvents.once(child, "exit");
        child.kill();
        await exited;
      }
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  },
);
