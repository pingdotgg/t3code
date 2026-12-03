import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RightPanelSurface } from "../../rightPanelStore";

// The pull request panel's module stays pending until the test lets it load.
const mocks = vi.hoisted(() => ({ panelModule: Promise.withResolvers<void>() }));

function setup() {
  mocks.panelModule = Promise.withResolvers<void>();
}

vi.mock(import("../pullRequest/PullRequestDetailPanel"), async () => {
  await mocks.panelModule.promise;
  return {
    PullRequestDetailPanel: ((props: {
      reference: { repository: string; number: number };
      initialTab: string;
    }) => (
      <div data-testid="pull-request-panel">
        {props.reference.repository}#{props.reference.number} {props.initialTab}
      </div>
    )) as never,
  };
});
vi.mock(import("../pullRequest/PullRequestGhosts"), () => ({
  PullRequestDetailGhost: (() => <div role="status">Loading panel</div>) as never,
}));
vi.mock(import("../PersistentThreadTerminals"), () => ({
  PersistentThreadTerminalPanel: (() => null) as never,
}));
vi.mock(import("./LinkedThreadPane"), () => ({ LinkedThreadPane: (() => null) as never }));
vi.mock(import("./SideThreadPane"), () => ({ default: (() => null) as never }));

import { render } from "../../../test/render";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";

const environmentId = EnvironmentId.make("environment-local");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));
const pullRequestSurface = {
  id: "pull-request:project-1:acme/app#7",
  kind: "pull-request",
  projectId: "project-1",
  repository: "acme/app",
  number: 7,
  detailTab: "timeline",
} satisfies RightPanelSurface;
function surfaceProps(surface: RightPanelSurface): ComponentProps<typeof RightPanelSurfaceContent> {
  return {
    surface,
    activeSurfaceId: surface.id,
    threadRef,
    environmentId,
    visible: true,
    composerDraftTarget: threadRef,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    configuredPreviewUrls: [],
    workspaceMutationId: null,
    workspaceRevision: null,
    getShortcutContext: () => ({}) as never,
    onSendAnnotation: () => {},
    onCloseSurface: () => {},
    terminal: {} as never,
    pullRequest: {
      capabilityKnown: true,
      supported: true,
      projectId: ProjectId.make("project-1"),
      pullRequests: [],
      linkedPullRequest: null,
      branchPullRequest: null,
      onBack: undefined,
    },
    issuesSupported: true,
    files: {} as never,
    sideChatParentPanel: {} as never,
  };
}

describe("RightPanelSurfaceContent", () => {
  it("shows the loading ghost until a pull request panel's code arrives, then the panel", async () => {
    setup();
    await using screen = await render(
      <RightPanelSurfaceContent {...surfaceProps(pullRequestSurface)} />,
    );
    await expect.element(screen.getByRole("status")).toHaveTextContent("Loading panel");
    expect(screen.container.querySelector("[data-testid=pull-request-panel]")).toBeNull();

    mocks.panelModule.resolve();

    await expect
      .element(screen.getByTestId("pull-request-panel"))
      .toHaveTextContent("acme/app#7 timeline");
    expect(screen.container.querySelector("[role=status]")).toBeNull();
  });
});
