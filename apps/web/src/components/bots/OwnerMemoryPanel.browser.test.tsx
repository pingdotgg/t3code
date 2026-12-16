// The owner's memory page: what bots kept, as plain text, with its count, filters, recording switch and what
// deleting can't reach.
import { EnvironmentId, ProjectId, type BotsMemoryListResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { OwnerMemoryPanel } from "./OwnerMemoryPanel";

const environmentId = EnvironmentId.make("laptop");

const state = vi.hoisted(() => ({
  pages: [] as Array<unknown>,
  calls: [] as Array<{ readonly kind: string; readonly input: unknown }>,
  fail: null as string | null,
  /** A failure for one command alone, by kind. */
  failKind: null as { readonly kind: string; readonly message: string } | null,
  walCleared: true,
  canOperate: true,
  recording: true,
  canOperateTrue: null as unknown,
  canOperateFalse: null as unknown,
}));

const canOperateTrue = Atom.make(true);
const canOperateFalse = Atom.make(false);
state.canOperateTrue = canOperateTrue;
state.canOperateFalse = canOperateFalse;

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [
    {
      environmentId,
      id: ProjectId.make("proj-1"),
      title: "Invincible",
      workspaceRoot: "/repos/invincible",
      archivedAt: null,
      pinned: false,
      scripts: [],
    } as never,
  ],
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      listBotMemory: {
        __memoryCmd: "list",
        permissionAtom: () => (state.canOperate ? state.canOperateTrue : state.canOperateFalse),
      } as never,
      setBotMemoryRecording: {
        __memoryCmd: "setRecording",
        permissionAtom: () => (state.canOperate ? state.canOperateTrue : state.canOperateFalse),
      } as never,
      updateBotMemory: { __memoryCmd: "update" } as never,
      deleteBotMemory: { __memoryCmd: "delete" } as never,
      deleteAllBotMemory: { __memoryCmd: "deleteAll" } as never,
    },
  };
});

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly __memoryCmd?: string }) =>
    (value: { readonly input: unknown }) => {
      const kind = command.__memoryCmd ?? "unknown";
      state.calls.push({ kind, input: value.input });
      if (state.fail !== null) {
        return Promise.resolve(AsyncResult.failure(Cause.fail(new Error(state.fail))));
      }
      if (state.failKind?.kind === kind) {
        return Promise.resolve(AsyncResult.failure(Cause.fail(new Error(state.failKind.message))));
      }
      if (kind === "update") {
        const { key, text } = value.input as { readonly key: string; readonly text: string };
        const was = (state.pages[0] as BotsMemoryListResult | undefined)?.items.find(
          (one) => one.key === key,
        );
        return Promise.resolve(
          AsyncResult.success({ item: { ...was!, text }, walCleared: state.walCleared }),
        );
      }
      if (kind === "delete") {
        return Promise.resolve(
          AsyncResult.success({ removed: true, walCleared: state.walCleared }),
        );
      }
      if (kind === "deleteAll") {
        state.pages = [];
        return Promise.resolve(
          AsyncResult.success({ items: 3, botMemories: 2, walCleared: state.walCleared }),
        );
      }
      if (kind === "setRecording") {
        state.recording = (value.input as { readonly enabled: boolean }).enabled;
        return Promise.resolve(AsyncResult.success({ recording: state.recording }));
      }
      // The first page, or the next one when the page asks from where the last ended.
      const asked = value.input as { readonly before?: string };
      const page = (state.pages[asked.before === undefined ? 0 : 1] ??
        emptyPage()) as BotsMemoryListResult;
      return Promise.resolve(AsyncResult.success({ ...page, recording: state.recording }));
    }) as never,
}));

const item = (
  n: number,
  more: Partial<BotsMemoryListResult["items"][number]> = {},
): BotsMemoryListResult["items"][number] => ({
  key: `memory/items/2026-12-13T0${n}:00:00.000Z-run-${n}-0-abcdef`,
  kind: "seen",
  bot: "books",
  project: "/repos/invincible",
  run: `run-${n}`,
  at: `2026-12-13T0${n}:00:00.000Z`,
  sources: ["gmail"],
  text: `Item ${n}`,
  redacted: false,
  ...more,
});

function emptyPage(): BotsMemoryListResult {
  return { items: [], next: null, total: 0, cap: 20_000, recording: state.recording };
}

function reset(pages: ReadonlyArray<BotsMemoryListResult>) {
  state.pages = [...pages];
  state.calls = [];
  state.fail = null;
  state.failKind = null;
  state.walCleared = true;
  state.canOperate = true;
  state.recording = true;
}

async function desktop() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(1280, 900);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const listCalls = () =>
  state.calls.filter((call) => call.kind === "list").map((call) => call.input);

describe("OwnerMemoryPanel", () => {
  it("lists what bots kept as plain text, with kinds, sources, the count and what deleting can't reach", async () => {
    await using _ = await desktop();
    reset([
      {
        items: [
          item(3, {
            kind: "task",
            text: "Asked: <b>bold?</b> **not markdown** [link](https://example.com)",
            sources: ["*"],
          }),
          item(2, { kind: "fact", text: "The owner's accountant is Birte.", redacted: true }),
          item(1),
        ],
        next: null,
        total: 3,
        cap: 20_000,
        recording: true,
      },
    ]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    await expect.element(screen.getByTestId("memory-count")).toHaveTextContent("3 of 20,000 kept");
    const list = screen.getByRole("list", { name: "Remembered items" });
    await expect.element(list).toBeVisible();
    const rows = list.getByRole("listitem");
    await expect.element(rows.nth(0)).toHaveAccessibleName(/^Task from @books, 2026-12-13/);
    expect(rows.nth(1).element().textContent).toContain("secret removed");
    expect(rows.nth(2).element().textContent).toContain("gmail");

    // An item's text is never parsed: tags and markdown show as written.
    const first = rows.nth(0).getByTestId("memory-text");
    await expect
      .element(first)
      .toHaveTextContent("Asked: <b>bold?</b> **not markdown** [link](https://example.com)");
    expect(first.element().querySelector("b, strong, a")).toBeNull();

    // An unwalled bot's source says why it is "any server".
    await expect
      .element(rows.nth(0).getByText("any server"))
      .toHaveAccessibleName(/no wall, so its task could reach every server/);

    await expect.element(screen.getByText("What deleting can't reach")).toBeVisible();
    await expect.element(screen.getByText(/at most 90 days/)).toBeVisible();
    // Read once a time the panel opens (twice under StrictMode), always for the first page.
    expect(new Set(listCalls().map((input) => JSON.stringify(input)))).toEqual(
      new Set([JSON.stringify({ limit: 50 })]),
    );
  });

  it("collapses a long item behind Show more, and Enter on a focused item edits it, Escape cancelling", async () => {
    await using _ = await desktop();
    const long = Array.from({ length: 12 }, (_, n) => `Line ${n + 1} of a long mail.`).join("\n");
    reset([
      { items: [item(1, { text: long })], next: null, total: 1, cap: 20_000, recording: true },
    ]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    const more = screen.getByRole("button", { name: "Show more" });
    await expect.element(more).toHaveAttribute("aria-expanded", "false");
    await more.click();
    await expect
      .element(screen.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
    await screen.getByRole("button", { name: "Show less" }).click();
    await expect.element(screen.getByRole("button", { name: "Show more" })).toBeVisible();

    const row = screen.getByRole("list", { name: "Remembered items" }).getByRole("listitem");
    (row.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    const editor = screen.getByRole("textbox", { name: "Edit item" });
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("textbox", { name: "Edit item" }))
      .not.toBeInTheDocument();
    await expect.element(row).toHaveFocus();
    expect(state.calls.filter((call) => call.kind === "update")).toEqual([]);
  });

  it("searches on Enter, filters by bot, and loads more from where the page ended", async () => {
    await using _ = await desktop();
    reset([
      {
        items: [item(3), item(2, { bot: "triage" })],
        next: "memory/items/2026-12-13T02:00:00.000Z-run-2-0-abcdef",
        total: 3,
        cap: 20_000,
        recording: true,
      },
      { items: [item(1)], next: null, total: 3, cap: 20_000, recording: true },
    ]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    await screen.getByRole("button", { name: "Load more" }).click();
    await expect
      .poll(
        () =>
          screen.getByRole("list", { name: "Remembered items" }).getByRole("listitem").elements()
            .length,
      )
      .toBe(3);
    expect(
      screen.getByRole("list", { name: "Remembered items" }).getByRole("listitem").nth(2).element()
        .textContent,
    ).toContain("Item 1");
    expect(listCalls().find((input) => "before" in (input as object))).toEqual({
      before: "memory/items/2026-12-13T02:00:00.000Z-run-2-0-abcdef",
      limit: 50,
    });

    await screen.getByRole("textbox", { name: "Search memory" }).fill("bank");
    await userEvent.keyboard("{Enter}");
    await expect.poll(() => listCalls().at(-1)).toEqual({ text: "bank", limit: 50 });

    // The filters name what they show, never their internal values.
    await expect
      .element(screen.getByRole("combobox", { name: "Bot" }))
      .toHaveTextContent("All bots");
    await expect
      .element(screen.getByRole("combobox", { name: "Project" }))
      .toHaveTextContent("All projects");
    await screen.getByRole("combobox", { name: "Bot" }).click();
    await screen.getByRole("option", { name: "@triage" }).click();
    await expect.poll(() => listCalls().at(-1)).toEqual({ bot: "triage", text: "bank", limit: 50 });
  });

  it("turns recording off and on, and the empty page says which", async () => {
    await using _ = await desktop();
    reset([emptyPage()]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    await expect.element(screen.getByText("Nothing remembered yet")).toBeVisible();
    await expect.element(screen.getByText(/Recording is on\./)).toBeVisible();
    const recording = screen.getByRole("switch");
    await expect.element(recording).toBeChecked();
    await recording.click();
    await expect.element(recording).not.toBeChecked();
    expect(state.calls.filter((call) => call.kind === "setRecording")).toEqual([
      { kind: "setRecording", input: { enabled: false } },
    ]);
    await expect.element(screen.getByText(/Recording is off/).first()).toBeVisible();
  });

  it("says a client without operate access can't read it, and shows the server's refusal", async () => {
    await using _ = await desktop();
    reset([]);
    state.canOperate = false;
    {
      await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);
      await expect.element(screen.getByText("Memory needs operate access")).toBeVisible();
      expect(listCalls()).toEqual([]);
    }

    reset([]);
    state.fail = "The owner's memory can't be read or changed on this server right now.";
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);
    await expect.element(screen.getByText("The memory couldn't be read or changed")).toBeVisible();
    await expect.element(screen.getByText(/can't be read or changed on this server/)).toBeVisible();
  });

  it("saves an edit, shows a refusal beside it, and dates read as the app's do, with the notice above the list", async () => {
    await using _ = await desktop();
    reset([{ items: [item(2), item(1)], next: null, total: 2, cap: 20_000, recording: true }]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    // The notice comes before the list, so a long list can't push it out of sight.
    const notice = screen.getByText("What deleting can't reach").element();
    const list = screen.getByRole("list", { name: "Remembered items" });
    await expect.element(list).toBeVisible();
    expect(
      notice.compareDocumentPosition(list.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    // No seconds: relative, the full time on hover.
    for (const time of list.element().querySelectorAll("time")) {
      expect(time.textContent ?? "").not.toMatch(/\d{1,2}:\d{2}:\d{2}/);
    }

    const first = list.getByRole("listitem").nth(0);
    await first.getByRole("button", { name: "Edit item" }).click();
    state.failKind = {
      kind: "update",
      message: "That text holds something shaped like a secret, which memory never stores.",
    };
    await screen
      .getByRole("textbox", { name: "Edit item" })
      .fill("key ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    await screen.getByRole("button", { name: "Save" }).click();
    await expect
      .element(screen.getByText(/shaped like a secret, which memory never stores/))
      .toBeVisible();
    await expect.element(screen.getByRole("textbox", { name: "Edit item" })).toBeVisible();

    state.failKind = null;
    await screen.getByRole("textbox", { name: "Edit item" }).fill("Item 2, corrected.");
    await screen.getByRole("button", { name: "Save" }).click();
    await expect
      .element(screen.getByRole("textbox", { name: "Edit item" }))
      .not.toBeInTheDocument();
    expect(first.getByTestId("memory-text").element().textContent).toBe("Item 2, corrected.");
    expect(state.calls.filter((call) => call.kind === "update").at(-1)?.input).toEqual({
      key: item(2).key,
      text: "Item 2, corrected.",
    });
  });

  it("asks before deleting one, from the Delete key too, and says when the log clears later", async () => {
    await using _ = await desktop();
    reset([{ items: [item(2), item(1)], next: null, total: 2, cap: 20_000, recording: true }]);
    state.walCleared = false;
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    const rows = screen.getByRole("list", { name: "Remembered items" }).getByRole("listitem");
    await expect.element(rows.nth(1)).toBeVisible();
    (rows.nth(1).element() as HTMLElement).focus();
    await userEvent.keyboard("{Delete}");
    await expect.element(screen.getByText("Delete this item?")).toBeVisible();
    expect(state.calls.filter((call) => call.kind === "delete")).toEqual([]);
    await screen.getByRole("button", { name: "Delete item", exact: true }).click();
    await expect.poll(() => rows.elements().length).toBe(1);
    expect(state.calls.filter((call) => call.kind === "delete").map((call) => call.input)).toEqual([
      { key: item(1).key },
    ]);
    await expect.element(screen.getByTestId("memory-count")).toHaveTextContent("1 of 20,000 kept");
    await expect
      .element(screen.getByText(/log still holds it until its next checkpoint/))
      .toBeVisible();
  });

  it("deletes all only once the phrase is typed exactly", async () => {
    await using _ = await desktop();
    reset([{ items: [item(2), item(1)], next: null, total: 3, cap: 20_000, recording: true }]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    await screen.getByRole("button", { name: "Delete all memory…" }).click();
    const confirm = screen.getByRole("button", { name: "Delete all memory", exact: true });
    const typed = screen.getByRole("textbox", { name: "Type delete all memory to confirm" });
    await expect.element(confirm).toBeDisabled();
    await typed.fill("Delete all memory");
    await expect.element(confirm).toBeDisabled();
    await typed.fill("delete all memory");
    await expect.element(confirm).toBeEnabled();
    await confirm.click();
    expect(
      state.calls.filter((call) => call.kind === "deleteAll").map((call) => call.input),
    ).toEqual([{ confirm: "delete all memory" }]);
    await expect.element(screen.getByText(/Deleted 3 items and 2 bots' own notes/)).toBeVisible();
    await expect.element(screen.getByText("Nothing remembered yet")).toBeVisible();
  });
});
