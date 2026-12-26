import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { assert, describe, it } from "@effect/vitest";

import { mayOpenInPanel, panelHostThread, workspaceCommitOf } from "./openChangeRequest.ts";

const project = (id: string, repository: string) =>
  ({
    id: ProjectId.make(id),
    repositoryIdentity: {
      canonicalKey: `github.com/${repository}`,
      provider: SourceControlProviderKind.make("github"),
      displayName: repository,
      owner: repository.split("/")[0],
      name: repository.split("/")[1],
    },
  }) as never;

const projects = [project("api", "acme/api"), project("web", "acme/web")];

describe("commit links (#48573)", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  it("names a commit in the project's own repository only", () => {
    assert.isTrue(mayOpenInPanel(`https://github.com/acme/api/commit/${sha}`));
    assert.strictEqual(
      workspaceCommitOf(`https://github.com/acme/api/commit/${sha}`, projects[0]),
      sha,
    );
    assert.isNull(workspaceCommitOf(`https://github.com/acme/web/commit/${sha}`, projects[0]));
    assert.isNull(workspaceCommitOf("https://github.com/acme/api/pull/3", projects[0]));
  });

  it("opens a side chat's links in its parent's panel", () => {
    const thread = (id: string, parentThreadId: string | null, sideChat?: boolean) => ({
      id: ThreadId.make(id),
      lineage: {
        parentThreadId: parentThreadId === null ? null : ThreadId.make(parentThreadId),
        ...(sideChat ? { sideChat } : {}),
      },
    });
    const threads = [
      thread("parent", null),
      thread("side", "parent", true),
      thread("fork", "parent"),
    ];
    assert.strictEqual(panelHostThread(threads, ThreadId.make("side")).host?.id, "parent");
    assert.strictEqual(panelHostThread(threads, ThreadId.make("side")).clicked?.id, "side");
    assert.strictEqual(panelHostThread(threads, ThreadId.make("fork")).host?.id, "fork");
  });
});
