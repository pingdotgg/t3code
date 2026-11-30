import {
  EnvironmentId,
  KinAgentId,
  KinOrgId,
  KinPersonId,
  KinRecordId,
  KinRecordKey,
  type KinRecordDetail,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// The host: the task as read, what each update was sent, and a refusal it answers with when set.
const host = vi.hoisted(() => ({
  item: null as unknown,
  updates: [] as Array<Record<string, unknown>>,
  ticks: [] as Array<Record<string, unknown>>,
  looked: [] as Array<Record<string, unknown>>,
  refuse: null as string | null,
  /** Who Work can name, beyond the reader; set by a test that puts people on a task. */
  people: [] as Array<{ readonly personId: string; readonly displayName: string }>,
}));

vi.mock(import("./useKinWork"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinWork: (() => ({ _tag: "ready", live: { seq: 1, summary: null }, stale: false })) as never,
  useKinWorkDirectory: (() => ({
    people: host.people.length === 0 ? null : host.people,
    names: {
      people: new Map([
        ["rhea", "Rhea"],
        ...host.people.map((one) => [one.personId, one.displayName] as const),
      ]),
      agents: new Map([[KinAgentId.make("chief"), "Chief of staff"]]),
      me: KinPersonId.make("rhea"),
      zone: "UTC",
      readerZone: "UTC",
    },
  })) as never,
  useKinWorkItemWatch: () => {},
}));
vi.mock(import("./useKinPlaces"), () => ({
  useKinDestinations: (() => ({
    destinations: ["chats", "tasks", "money", "clients", "docs"],
    known: true,
  })) as never,
}));
vi.mock(import("./useKinMoney"), async (importOriginal) => ({
  ...(await importOriginal()),
  useKinAskAgent: () => null,
  useKinLists: (() => ({ state: { _tag: "loading" } })) as never,
}));
vi.mock(import("./useKinHost"), async (importOriginal) => ({
  ...(await importOriginal()),
  kinHostConnected: () => true,
}));
// The list's own reads are its tests'; here the task is opened by its address.
vi.mock(import("./KinWorkTasks"), async (importOriginal) => ({
  ...(await importOriginal()),
  KinWorkTaskList: (() => <ul />) as never,
}));
vi.mock(import("./kinClient"), async (importOriginal) => {
  const { commandRun } = await import("../../test/commandRun");
  const real = await importOriginal();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const { KinChatError: Refused } = await import("@t3tools/contracts");
  const allowed = Atom.make(true);
  const workItem = Atom.make(() => AsyncResult.success(host.item));
  return {
    ...real,
    kinClient: {
      ...real.kinClient,
      workItem: () => workItem,
      workUpdate: {
        label: "test:workUpdate",
        permissionAtom: () => allowed,
        run: commandRun(
          async (_registry: unknown, { input }: { readonly input: Record<string, unknown> }) => {
            host.updates.push(input);
            if (host.refuse !== null)
              return AsyncResult.failure(
                Cause.fail(new Refused({ reason: "not_allowed", message: host.refuse })),
              );
            const { orgId: _org, key: _key, rev, ...changed } = input;
            return AsyncResult.success({
              ...(host.item as KinRecordDetail),
              ...changed,
              rev: Number(rev) + 1,
            });
          },
        ),
      },
      workTickStep: {
        label: "test:workTickStep",
        permissionAtom: () => allowed,
        run: commandRun(
          async (_registry: unknown, { input }: { readonly input: Record<string, unknown> }) => {
            host.ticks.push(input);
            const item = host.item as KinRecordDetail;
            const checklist = (item.checklist ?? []).map((step, index) =>
              index === input.index ? { ...step, done: input.done === true } : step,
            );
            return AsyncResult.success({ ...item, checklist, rev: item.rev + 1 });
          },
        ),
      },
      workLooked: {
        label: "test:workLooked",
        permissionAtom: () => allowed,
        run: commandRun(
          async (_registry: unknown, { input }: { readonly input: Record<string, unknown> }) => {
            host.looked.push(input);
            return AsyncResult.success({});
          },
        ),
      },
    } as never,
  };
});

import "~/index.css";
import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { KinPlaceView } from "./KinPlaceView";

const orgId = KinOrgId.make("ambermill");
const rhea = { _tag: "person", personId: KinPersonId.make("rhea") } as const;

// Each test opens its own task: answers the host gave are shared by every screen on the page.
function setup(key: string, refuse: string | null, extra: Partial<KinRecordDetail> = {}) {
  const item: KinRecordDetail = {
    recordId: KinRecordId.make(`rec-${key}`),
    orgId,
    key: KinRecordKey.make(key),
    title: "Book the Ambermill van",
    state: "open",
    waitingOn: null,
    owner: rhea,
    category: null,
    side: "ours",
    dueAt: null,
    dueAllDay: false,
    late: false,
    confirmed: true,
    sensitive: false,
    working: false,
    pullRequest: null,
    rev: 4,
    createdAt: "2026-11-09T09:00:00.000Z",
    updatedAt: "2026-11-15T09:00:00.000Z",
    closedAt: null,
    notes: "For the Saturday fair.",
    source: { chatId: null, messageId: null },
    assignedBy: rhea,
    assignedAt: "2026-11-09T09:00:00.000Z",
    createdBy: rhea,
    links: [],
    changes: [],
    seq: 4,
    ...extra,
  } as unknown as KinRecordDetail;
  host.item = item;
  host.updates = [];
  host.ticks = [];
  host.looked = [];
  host.refuse = refuse;
  host.people = [];
  return item;
}

const screen = (key: string, onOpenKey: (key: KinRecordKey | null) => void = () => {}) =>
  render(
    <AppAtomRegistryProvider>
      <KinPlaceView
        environmentId={EnvironmentId.make("env-1")}
        orgId={orgId}
        place="tasks"
        tab="clients"
        onTab={() => {}}
        record={null}
        onGo={() => {}}
        openKey={KinRecordKey.make(key)}
        onOpenKey={onOpenKey}
        dialog={null}
        onDialog={() => {}}
        docLink={() => ""}
        onLeave={() => {}}
      />
    </AppAtomRegistryProvider>,
    { router: "/kin/env-1/ambermill/tasks" },
  );

async function retitle(title: string) {
  await userEvent.click(page.getByRole("button", { name: "Edit the brief" }));
  const box = page.getByRole("textbox", { name: "Title" });
  await userEvent.clear(box);
  await userEvent.type(box, title);
  return box;
}

describe("changing a task from its sheet", () => {
  it("saves the edited title at the revision it was read at, then a double click marks it done once", async () => {
    await page.viewport(1440, 900);
    setup("T-41", null);
    await using _screen = await screen("T-41");

    await retitle("Book the Ambermill van and driver");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(host.updates).toEqual([
      { orgId, key: "T-41", rev: 4, title: "Book the Ambermill van and driver" },
    ]);

    await userEvent.dblClick(page.getByRole("button", { name: "Mark done" }).first());
    await expect.element(page.getByRole("button", { name: "Reopen" }).first()).toBeVisible();
    expect(host.updates.slice(1)).toEqual([{ orgId, key: "T-41", rev: 5, state: "done" }]);
  });

  it("shows the host's refusal and keeps the title as typed", async () => {
    await page.viewport(1440, 900);
    setup("T-42", "Only Rhea can change this task.");
    await using _screen = await screen("T-42");

    const box = await retitle("Book the Ambermill van and driver");
    await userEvent.click(page.getByRole("button", { name: "Save" }));
    await expect.element(page.getByText("Only Rhea can change this task.")).toBeVisible();
    await expect.element(box).toHaveValue("Book the Ambermill van and driver");
  });

  it("ticks a step by its box without a revision, and marks the task urgent from More", async () => {
    await page.viewport(1440, 900);
    const can = {
      states: ["done"],
      edit: true,
      party: true,
      project: true,
      clearProject: true,
      give: true,
      takeBack: false,
      mark: true,
      unmark: true,
      share: false,
      confirm: false,
    } as const;
    setup("T-43", null, {
      can: { ...can, states: [...can.states] },
      checklist: [
        { title: "Fields and states", done: true },
        { title: "Wireframe", done: false },
      ],
      steps: { done: 1, of: 2 },
    });
    await using _screen = await screen("T-43");

    await expect.element(page.getByText("Steps · 1 of 2")).toBeVisible();
    await userEvent.click(page.getByRole("checkbox", { name: "Tick: Wireframe" }));
    await expect.element(page.getByRole("checkbox", { name: "Untick: Wireframe" })).toBeChecked();
    expect(host.ticks).toEqual([{ orgId, key: "T-43", index: 1, title: "Wireframe", done: true }]);
    await expect
      .element(page.getByText("Every step is ticked. Mark the task done when it's finished."))
      .toBeVisible();

    await userEvent.click(page.getByRole("button", { name: /^More/ }));
    await userEvent.click(page.getByRole("switch", { name: "Urgent" }));
    await expect.element(page.getByRole("switch", { name: "Urgent" })).toBeChecked();
    expect(host.updates).toEqual([{ orgId, key: "T-43", rev: 5, urgent: true }]);
  });

  it("puts someone on a task beside its holder, takes them off, and the reader leaves it", async () => {
    await page.viewport(1440, 900);
    const dev = { _tag: "person", personId: KinPersonId.make("dev") } as const;
    const meera = { _tag: "person", personId: KinPersonId.make("meera") } as const;
    setup("T-44", null, {
      owner: dev,
      alsoOn: [rhea],
      can: {
        states: ["done"],
        edit: true,
        party: true,
        project: true,
        clearProject: true,
        give: true,
        takeBack: false,
        mark: true,
        unmark: true,
        share: false,
        confirm: false,
      },
    });
    host.people = [
      { personId: "dev", displayName: "Dev Malhotra" },
      { personId: "meera", displayName: "Meera Rao" },
    ];
    const opened = vi.fn();
    await using _screen = await screen("T-44", opened);

    // The holder isn't offered, nor whoever is already on it.
    await userEvent.click(page.getByRole("button", { name: /^More/ }));
    await userEvent.click(page.getByRole("button", { name: "Put someone on it" }));
    await expect
      .element(page.getByRole("menuitem", { name: "Dev Malhotra" }))
      .not.toBeInTheDocument();
    await userEvent.click(page.getByRole("menuitem", { name: "Meera Rao" }));
    await expect.element(page.getByText("Meera Rao is on it.")).toBeVisible();
    expect(host.updates).toEqual([{ orgId, key: "T-44", rev: 4, alsoOn: [rhea, meera] }]);

    await userEvent.click(page.getByRole("button", { name: "Take Meera off it" }));
    await expect.element(page.getByText("Meera Rao is off it.")).toBeVisible();
    expect(host.updates.slice(1)).toEqual([{ orgId, key: "T-44", rev: 5, alsoOn: [rhea] }]);

    // Leaving may hide the task from the reader, so the sheet closes and the list says so.
    await userEvent.click(page.getByRole("button", { name: "Leave this task" }));
    await vi.waitFor(() => expect(opened.mock.calls.at(-1)?.[0]).toBeNull());
    expect(host.updates.slice(2)).toEqual([{ orgId, key: "T-44", rev: 6, alsoOn: [] }]);
  });

  it("shows changes since the last look, including by the reader's agent, and posts looked once when visible", async () => {
    await page.viewport(1440, 900);
    const meera = { _tag: "person", personId: KinPersonId.make("meera") } as const;
    const chief = { _tag: "agent", agentId: KinAgentId.make("chief") } as const;
    setup("T-45", null, {
      lookedAt: "2026-11-10T09:00:00.000Z",
      updatedAt: "2026-11-15T09:00:00.000Z",
      changes: [
        {
          seq: 5,
          at: "2026-11-15T09:00:00.000Z",
          by: chief,
          via: "lead",
          askedBy: rhea.personId,
          kind: "updated",
          fields: [{ field: "state", from: "open", to: "doing" }],
        },
        {
          seq: 4,
          at: "2026-11-14T09:00:00.000Z",
          by: meera,
          via: "owner",
          kind: "updated",
          fields: [{ field: "title", from: "Old", to: "Book the Ambermill van" }],
        },
      ],
    });
    host.people = [{ personId: "meera", displayName: "Meera" }];
    await using _screen = await screen("T-45");

    const line = page.getByRole("button", {
      name: /2 changes since .*: Chief of staff, for you, started on it · Meera renamed it\. Open history\./,
    });
    await expect.element(line).toBeVisible();
    await vi.waitFor(() =>
      expect(host.looked).toEqual([
        {
          orgId,
          recordId: "rec-T-45",
          upTo: "2026-11-15T09:00:00.000Z",
        },
      ]),
    );
  });

  it("omits the since-looked line and skips looked on an older host without lookedAt", async () => {
    await page.viewport(1440, 900);
    setup("T-46", null);
    await using _screen = await screen("T-46");

    await expect.element(page.getByText("Book the Ambermill van")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /Open history\./ }))
      .not.toBeInTheDocument();
    expect(host.looked).toEqual([]);
  });
});
