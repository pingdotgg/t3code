import { RegistryContext } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { render } from "../../test/render";
import { ThreadGroupDialog } from "./ThreadGroupDialog";

const ENV_ID = EnvironmentId.make("primary");
const PROJECT_ID = ProjectId.make("project-1");

function makeThread(
  id: string,
  title: string,
  group: ThreadGroup | null = null,
): EnvironmentThreadShell {
  return {
    environmentId: ENV_ID,
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title,
    group,
    archivedAt: null,
    settledOverride: null,
    pinnedAt: null,
    snoozedUntil: null,
    autoSettleDisabledAt: null,
    branch: null,
    worktreePath: null,
    runtime: null,
    latestRun: null,
    lineage: { relationshipToParent: null },
    source: { kind: "user" },
    modelSelection: { provider: "codex", model: "gpt-5" },
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  } as unknown as EnvironmentThreadShell;
}

describe("ThreadGroupDialog nested groups", () => {
  it("creates a subgroup by invoking onStartNewThreadInSubgroup or moving checked threads", async () => {
    const parentGroup: ThreadGroup = { id: "fem", name: "Fatih Emergency Money" };
    const t1 = makeThread("t-1", "Budget triage", parentGroup);
    const t2 = makeThread("t-2", "Invoice follow-up", parentGroup);
    const shells = [t1, t2];

    {
      const onStartNew = vi.fn();
      const setGroups = vi.fn().mockResolvedValue([]);
      const close = vi.fn();
      await using _screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <ThreadGroupDialog
            request={{
              kind: "create-subgroup",
              parentGroup,
              threads: shells,
              onStartNewThreadInSubgroup: onStartNew,
            }}
            close={close}
            shells={shells}
            setGroups={setGroups}
          />
        </RegistryContext.Provider>,
      );

      await expect.element(page.getByText("Inside Fatih Emergency Money")).toBeVisible();
      await page.getByPlaceholder("Subgroup name").fill("Funneling");
      await expect
        .element(page.getByRole("button", { name: "Create & start thread" }))
        .toBeVisible();

      await page.getByRole("button", { name: "Create & start thread" }).click();
      expect(onStartNew).toHaveBeenCalledOnce();
      expect(onStartNew.mock.calls[0]?.[0]).toMatchObject({
        name: "Funneling",
        parents: [{ id: "fem", name: "Fatih Emergency Money" }],
      });
      expect(setGroups).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
    }

    {
      const setGroups = vi.fn().mockResolvedValue([]);
      const close = vi.fn();
      await using _screen = await render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <ThreadGroupDialog
            request={{
              kind: "create-subgroup",
              parentGroup,
              threads: shells,
            }}
            close={close}
            shells={shells}
            setGroups={setGroups}
          />
        </RegistryContext.Provider>,
      );

      await page.getByPlaceholder("Subgroup name").fill("Outreach");
      await expect.element(page.getByRole("button", { name: "Create subgroup" })).toBeDisabled();
      await page.getByText("Budget triage").click();
      await expect.element(page.getByRole("button", { name: "Move 1 thread" })).toBeEnabled();
      await page.getByRole("button", { name: "Move 1 thread" }).click();

      await vi.waitFor(() => expect(setGroups).toHaveBeenCalledOnce());
      expect(setGroups.mock.calls[0]?.[0]).toEqual([
        {
          thread: t1,
          group: expect.objectContaining({
            name: "Outreach",
            parents: [{ id: "fem", name: "Fatih Emergency Money" }],
          }),
        },
      ]);
      expect(close).toHaveBeenCalledOnce();
    }
  });

  it("allows creating same-named subgroups under different parents from Add to group", async () => {
    const work: ThreadGroup = { id: "work", name: "Work" };
    const personal: ThreadGroup = { id: "personal", name: "Personal" };
    const workFunneling: ThreadGroup = {
      id: "work-funneling",
      name: "Funneling",
      parents: [{ id: "work", name: "Work" }],
    };
    const shells = [
      makeThread("t-work", "Work task", work),
      makeThread("t-work-f", "Work funnel", workFunneling),
      makeThread("t-personal", "Personal task", personal),
      makeThread("t-target", "New funnel thread", null),
    ];
    const target = shells[3]!;
    const setGroups = vi.fn().mockResolvedValue([]);
    const close = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadGroupDialog
          request={{ kind: "add", threads: [target] }}
          close={close}
          shells={shells}
          setGroups={setGroups}
        />
      </RegistryContext.Provider>,
    );

    await expect.element(page.getByText("Work /")).toBeVisible();
    await page.getByPlaceholder("Group name").fill("Funneling");

    await userEvent.click(page.getByRole("combobox", { name: "Parent group" }));
    await userEvent.click(page.getByRole("option", { name: "Personal" }));
    await page.getByRole("button", { name: "Create group" }).click();

    await vi.waitFor(() => expect(setGroups).toHaveBeenCalledOnce());
    expect(setGroups.mock.calls[0]?.[0]).toEqual([
      {
        thread: target,
        group: expect.objectContaining({
          name: "Funneling",
          parents: [{ id: "personal", name: "Personal" }],
        }),
      },
    ]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("excludes self and descendants when reparenting and updates direct and descendant threads", async () => {
    const root: ThreadGroup = { id: "root", name: "Root" };
    const sub: ThreadGroup = { id: "sub", name: "Sub", parents: [{ id: "root", name: "Root" }] };
    const leaf: ThreadGroup = {
      id: "leaf",
      name: "Leaf",
      parents: [
        { id: "root", name: "Root" },
        { id: "sub", name: "Sub" },
      ],
    };
    const other: ThreadGroup = { id: "other", name: "Other" };

    const tRoot = makeThread("t-root", "Root thread", root);
    const tSub = makeThread("t-sub", "Sub thread", sub);
    const tLeaf = makeThread("t-leaf", "Leaf thread", leaf);
    const tOther = makeThread("t-other", "Other thread", other);
    const shells = [tRoot, tSub, tLeaf, tOther];
    const setGroups = vi.fn().mockResolvedValue([]);
    const close = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadGroupDialog
          request={{ kind: "rename", group: sub, threads: [tSub] }}
          close={close}
          shells={shells}
          setGroups={setGroups}
        />
      </RegistryContext.Provider>,
    );

    const parentCombobox = page.getByRole("combobox", { name: "Parent group" });
    await expect.element(parentCombobox).toBeVisible();
    await userEvent.click(parentCombobox);

    await expect.element(page.getByRole("option", { name: "None (top-level)" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Root", exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Other", exact: true })).toBeVisible();
    await expect.element(page.getByRole("option", { name: /Root \/ Sub/ })).not.toBeInTheDocument();

    await userEvent.click(page.getByRole("option", { name: "Other", exact: true }));
    await page.getByLabelText("Name").fill("Sub 2");
    await page.getByRole("button", { name: "Save" }).click();

    await vi.waitFor(() => expect(setGroups).toHaveBeenCalledOnce());
    expect(setGroups.mock.calls[0]?.[0]).toEqual([
      {
        thread: tSub,
        group: {
          id: "sub",
          name: "Sub 2",
          parents: [{ id: "other", name: "Other" }],
        },
      },
      {
        thread: tLeaf,
        group: {
          id: "leaf",
          name: "Leaf",
          parents: [
            { id: "other", name: "Other" },
            { id: "sub", name: "Sub 2" },
          ],
        },
      },
    ]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("dissolving an intermediate subgroup promotes its threads and nested subgroups to its parent", async () => {
    const sub: ThreadGroup = { id: "sub", name: "Sub", parents: [{ id: "root", name: "Root" }] };
    const leaf: ThreadGroup = {
      id: "leaf",
      name: "Leaf",
      parents: [
        { id: "root", name: "Root" },
        { id: "sub", name: "Sub" },
      ],
    };
    const tSub = makeThread("t-sub", "Sub thread", sub);
    const tLeaf = makeThread("t-leaf", "Leaf thread", leaf);
    const shells = [tSub, tLeaf];
    const setGroups = vi.fn().mockResolvedValue([]);
    const close = vi.fn();

    await using _screen = await render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <ThreadGroupDialog
          request={{ kind: "dissolve", group: sub, threads: [tSub] }}
          close={close}
          shells={shells}
          setGroups={setGroups}
        />
      </RegistryContext.Provider>,
    );

    await expect
      .element(page.getByText("Threads and subgroups move up to the parent group."))
      .toBeVisible();
    await page.getByRole("button", { name: "Ungroup threads" }).click();

    await vi.waitFor(() => expect(setGroups).toHaveBeenCalledOnce());
    expect(setGroups.mock.calls[0]?.[0]).toEqual([
      {
        thread: tSub,
        group: { id: "root", name: "Root" },
      },
      {
        thread: tLeaf,
        group: {
          id: "leaf",
          name: "Leaf",
          parents: [{ id: "root", name: "Root" }],
        },
      },
    ]);
    expect(close).toHaveBeenCalledOnce();
  });
});
