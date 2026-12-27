import { describe, expect, it } from "vite-plus/test";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { groupListeningPorts, listeningPortUrl, portLabel } from "./listeningPorts.ts";

describe("listening ports", () => {
  it("ranks the shared worktree ahead of its project, sorts ports and leaves unrelated listeners last", () => {
    const threadId = ThreadId.make("current");
    const projectId = ProjectId.make("shop");
    const entry = {
      host: "*",
      pid: 101,
      processName: "vite",
      commandLine: null,
      cwd: null,
      startedAt: null,
      projectId,
      threadId: null,
      worktreePath: null,
      ownedByTerminal: false,
      url: listeningPortUrl(5173),
      port: 5173,
    };
    const groups = groupListeningPorts(
      [
        entry,
        { ...entry, projectId: null, port: 80 },
        { ...entry, worktreePath: "/repo/a", port: 8000 },
        { ...entry, threadId, port: 3000 },
      ],
      { threadId, projectId, worktreePath: "/repo/a" },
    );
    expect(groups.map((g) => g.entries.map((e) => e.port))).toEqual([[3000, 8000], [5173], [80]]);
    expect(entry.url).toBe("http://localhost:5173");
    expect(portLabel({ ...entry, cwd: "C:\\work\\shop" })).toBe("shop · PID 101");
  });
});
