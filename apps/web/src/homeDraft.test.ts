import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import { isHomeDraftOpen } from "./homeDraft";
import { getClientSettings } from "./hooks/useSettings";

const environmentId = EnvironmentId.make("home-environment");
const project = {
  environmentId,
  id: ProjectId.make("home-project"),
  title: "Home",
  workspaceRoot: "/home",
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as unknown as EnvironmentProject;

vi.mock(import("./state/entities"), async (original) => ({
  ...(await original()),
  readProjects: () => [project],
  readVisibleThreadShells: () => [],
  readThreadShell: () => null,
}));

it("is not the home draft's page while a pasted image is still being prepared", () => {
  const draftId = DraftId.make("home-draft");
  const projectRef = scopeProjectRef(environmentId, project.id);
  useComposerDraftStore
    .getState()
    .setLogicalProjectDraftThreadId(
      deriveLogicalProjectKeyFromSettings(
        project,
        selectProjectGroupingSettings(getClientSettings()),
      ),
      projectRef,
      draftId,
      { threadId: ThreadId.make("home-thread") },
    );
  const router = { state: { matches: [{ params: { draftId } }] } } as unknown as AnyRouter;
  expect(isHomeDraftOpen(router)).toBe(true);

  addPreparingComposerImages(draftId, [
    { id: "image", name: "shot.png", file: new File([], "shot.png"), hidden: false },
  ]);
  expect(isHomeDraftOpen(router)).toBe(false);
  removePreparingComposerImages(draftId, new Set(["image"]));
  expect(isHomeDraftOpen(router)).toBe(true);
});
