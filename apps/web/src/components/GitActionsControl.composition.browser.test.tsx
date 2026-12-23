import "../index.css";
import { RegistryProvider } from "@effect/atom-react";
import { EnvironmentId, ThreadId, type VcsStatusResult } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { vcsEnvironment } from "../state/vcs";
import { GitActionsControl } from "./GitActionsControl";
import { SharedTooltipProvider } from "./ui/shared-tooltip";

it("shows one tooltip at a time on the panel Changes row across label hover, row hover, and focus", async () => {
  const environmentId = EnvironmentId.make("test");
  const status: VcsStatusResult = {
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
    <RegistryProvider
      initialValues={[
        [
          vcsEnvironment.status({ environmentId, input: { cwd: "/repo" } }),
          AsyncResult.success(status),
          { skipInitialRun: true },
        ],
      ]}
    >
      <SharedTooltipProvider>
        <div className="p-16">
          <GitActionsControl
            threadRef={{ environmentId, threadId: ThreadId.make("test") }}
            target={{ key: "repo", cwd: "/repo", name: "Repo" }}
            displayMode="panel"
            showActions={false}
            showChanges
            onOpenChanges={() => {}}
          />
          <button type="button">Outside</button>
        </div>
      </SharedTooltipProvider>
    </RegistryProvider>,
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
