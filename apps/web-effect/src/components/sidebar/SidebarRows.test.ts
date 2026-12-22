import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import { sidebarProjectOf, sidebarThreadOf } from "./sidebarLogic.ts";
import { avatarProject } from "./SidebarRows.ts";

const remote = EnvironmentId.make("remote-env");
const project = sidebarProjectOf({
  id: ProjectId.make("proj-local"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title: "t3code",
  workspaceRoot: "/work/t3code",
  defaultProvider: null,
  defaultModel: null,
  icon: { kind: "emoji", value: "🚀" },
});
const threadIn = (icon: { readonly kind: "emoji"; readonly value: string } | null) =>
  sidebarThreadOf({
    id: ThreadId.make("thread-remote"),
    environmentId: remote,
    projectId: ProjectId.make("proj-remote"),
    title: "Remote thread",
    status: "idle",
    provider: ProviderInstanceId.make("devReplay"),
    model: "showcase",
    interactionMode: "default",
    runtimeMode: "full-access",
    branch: "main",
    updatedAt: "2026-11-26T03:00:00.000Z",
    latestMessagePreview: null,
    hasPendingApproval: false,
    lastError: null,
    groupProject: project.ref,
    memberProject: {
      id: ProjectId.make("proj-remote"),
      environmentId: remote,
      title: "t3code-box",
      workspaceRoot: "/remote/t3code",
      defaultProvider: null,
      defaultModel: null,
      icon,
    },
  });

it("a checkout without an icon shows its group's icon under its own name", () => {
  const avatar = avatarProject(threadIn(null), project, null);
  assert.deepStrictEqual(avatar?.icon, { kind: "emoji", value: "🚀" });
  assert.strictEqual(avatar?.title, "t3code-box");

  const own = avatarProject(threadIn({ kind: "emoji", value: "🛠️" }), project, null);
  assert.deepStrictEqual(own?.icon, { kind: "emoji", value: "🛠️" });
});
