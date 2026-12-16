// oxlint-disable effecttsgo/node-builtin-import -- spawns the standalone mock agent script to check how it exits.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "@effect/vitest";

const mockAgentPath = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "acp-mock-agent.ts",
);

const children: Array<NodeChildProcess.ChildProcess> = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

describe("acp-mock-agent", () => {
  it("exits when its stdin closes", async () => {
    const child = NodeChildProcess.spawn(process.execPath, [mockAgentPath], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    children.push(child);
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolve({ code, signal }));
      },
    );

    child.stdin.end();

    expect(await exited).toEqual({ code: 0, signal: null });
  });
});
