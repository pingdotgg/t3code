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

  it("collapses a long item behind Show more, which Enter on the focused item also opens", async () => {
    await using _ = await desktop();
    const long = Array.from({ length: 12 }, (_, n) => `Line ${n + 1} of a long mail.`).join("\n");
    reset([
      { items: [item(1, { text: long })], next: null, total: 1, cap: 20_000, recording: true },
    ]);
    await using screen = await render(<OwnerMemoryPanel environmentId={environmentId} />);

    const more = screen.getByRole("button", { name: "Show more" });
    await expect.element(more).toHaveAttribute("aria-expanded", "false");
    const row = screen.getByRole("list", { name: "Remembered items" }).getByRole("listitem");
    (row.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(screen.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
    await screen.getByRole("button", { name: "Show less" }).click();
    await expect.element(screen.getByRole("button", { name: "Show more" })).toBeVisible();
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
});
