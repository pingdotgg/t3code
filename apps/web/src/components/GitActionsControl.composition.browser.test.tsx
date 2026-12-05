import "../index.css";
import {
  EnvironmentId,
  SourceControlProviderKind,
  ThreadId,
  type VcsStatusResult,
} from "@t3tools/contracts";
import type { RunVcsStackedActionInput } from "@t3tools/client-runtime/state/vcs";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import * as Option from "effect/Option";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { GitActionsControl } from "./GitActionsControl";
import { PublishRepositoryDialog } from "./PublishRepositoryDialog";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

const publish = vi.hoisted(() => ({ run: vi.fn() }));
const commit = vi.hoisted(() => ({
  status: undefined as VcsStatusResult | undefined,
  run: vi.fn(),
}));

vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));

vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      ...commit.status,
      sources: [],
      versionControlSystems: [],
      sourceControlProviders: [["github", "GitHub"] as const, ["gitlab", "GitLab"] as const].map(
        ([kind, label]) => ({
          kind: SourceControlProviderKind.make(kind),
          label,
          status: "available",
          version: Option.none(),
          installHint: `Install ${label}`,
          detail: Option.none(),
          auth: {
            status: "authenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          },
        }),
      ),
    },
  }),
}));

vi.mock("~/state/sourceControlActions", () => ({
  useGitStackedAction: () => ({ run: commit.run }),
  useSourceControlActionRunning: vi.fn(),
  useVcsInitAction: vi.fn(),
  useVcsPullAction: vi.fn(),
  useSourceControlPublishRepositoryAction: () => ({
    isAllowed: true,
    isPending: false,
    run: publish.run,
  }),
}));

function setup() {
  commit.status = undefined;
  publish.run.mockReset();
  publish.run.mockReturnValue(new Promise(() => {}));
}

it("shows one tooltip at a time on the panel Changes row across label hover, row hover, and focus", async () => {
  setup();
  commit.status = {
    isRepo: true,
    hasPrimaryRemote: false,
    isDefaultRef: true,
    refName: "main",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "src/app.ts", insertions: 12, deletions: 3 }],
      insertions: 12,
      deletions: 3,
    },
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };
  await using _screen = await render(
    <SharedTooltipProvider>
      <div className="p-16">
        <GitActionsControl
          threadRef={{ environmentId: EnvironmentId.make("test"), threadId: ThreadId.make("test") }}
          target={{ key: "repo", cwd: "/repo", name: "Repo" }}
          displayMode="panel"
          showActions={false}
          showChanges
          onOpenChanges={() => {}}
        />
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  const label = page.getByText("Uncommitted");
  const count = page.getByText("+12");
  const outside = page.getByRole("button", { name: "Outside" });

  await userEvent.hover(label);
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toEqual(["Uncommitted"]);
  });

  await userEvent.hover(count);
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toHaveLength(1);
    expect(popups[0]).toContain("Code");
    expect(popups[0]).toContain("Total");
  });

  await userEvent.hover(outside);
  await vi.waitFor(() => {
    expect(document.querySelectorAll('[data-slot="tooltip-popup"]')).toHaveLength(0);
  });

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => {
    const popups = [...document.querySelectorAll('[data-slot="tooltip-popup"]')].map((el) =>
      el.textContent?.trim(),
    );
    expect(popups).toHaveLength(1);
    expect(popups[0]).toContain("Total");
  });
});
