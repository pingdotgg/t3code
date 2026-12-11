import { assert, describe, it } from "@effect/vitest";

import {
  parsePiTasksStoreText,
  piSessionIdFromSessionFile,
  piSessionTaskFileCandidates,
  piTasksProjectKey,
  piTasksScope,
} from "./piTasks.ts";

describe("piTasks", () => {
  it("derives Pi session ids and task-file candidates for both session scopes", () => {
    const sessionId = piSessionIdFromSessionFile(
      "/home/user/.pi/agent/sessions/--repo--/2026-10-09T15-03-50-593Z_01a12131-2240-77c8-9790-653feb24f821.jsonl",
    );
    assert.equal(sessionId, "01a12131-2240-77c8-9790-653feb24f821");
    assert.equal(piTasksProjectKey("/private/tmp/repo"), "--private-tmp-repo--");
    assert.deepEqual(
      piSessionTaskFileCandidates({
        cwd: "/repo",
        sessionId: sessionId!,
        scope: "session",
        agentDir: "/agent",
      }),
      [`/repo/.pi/tasks/tasks-${sessionId}.json`],
    );
    assert.deepEqual(
      piSessionTaskFileCandidates({
        cwd: "/repo",
        sessionId: sessionId!,
        scope: "session-global",
        agentDir: "/agent",
      }),
      [
        `/repo/.pi/tasks/tasks-${sessionId}.json`,
        `/agent/tasks/sessions/--repo--/tasks-${sessionId}.json`,
      ],
    );
  });

  it("uses project task-scope config over global config", () => {
    assert.equal(
      piTasksScope([{ taskScope: "session-global" }, { taskScope: "session" }]),
      "session",
    );
    assert.equal(piTasksScope([{ taskScope: "memory" }, {}]), "memory");
    assert.equal(piTasksScope([{ taskScope: "bogus" }]), "session");
  });

  it("parses only well-formed file-backed task records", () => {
    assert.deepEqual(
      parsePiTasksStoreText(
        JSON.stringify({
          nextId: 3,
          tasks: [
            {
              id: "1",
              subject: "One",
              description: "Detail",
              status: "pending",
              activeForm: "Working",
              owner: "pi",
              metadata: { source: "test" },
              blocks: ["2"],
              blockedBy: [],
              createdAt: 1,
              updatedAt: 2,
            },
            { id: "2", subject: "Two", description: "", status: "archived" },
            { id: "", subject: "Bad", status: "pending" },
          ],
        }),
      ),
      [
        {
          id: "1",
          subject: "One",
          description: "Detail",
          status: "pending",
          activeForm: "Working",
          owner: "pi",
          metadata: { source: "test" },
          blocks: ["2"],
          blockedBy: [],
          createdAt: 1,
          updatedAt: 2,
        },
      ],
    );
    assert.isUndefined(parsePiTasksStoreText("[]"));
    assert.isUndefined(parsePiTasksStoreText("not json"));
  });
});
