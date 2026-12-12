import * as Effect from "effect/Effect";
import type {
  ConnectionCatalogEntry,
  NetworkStatus,
  SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  IssueOperationError,
  IssueTrackerKind,
  WS_METHODS,
  type EnvironmentId,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { NoteCaptureDialogHost } from "~/components/issue/NoteCaptureDialog";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { applyThemePalette } from "~/themePalette";
import "~/index.css";

import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { act, render } from "../../../../test/render";
import { NotePicker } from "./NotePicker";

// Supply an established connection so the list and retry use the real query atoms over fixture RPCs.
vi.mock("~/connection/runtime", async () => {
  const [connection, Effect, Layer, Option, Stream, SubscriptionRef, { Atom }, fixture] =
    await Promise.all([
      import("@t3tools/client-runtime/connection"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("effect/Option"),
      import("effect/Stream"),
      import("effect/SubscriptionRef"),
      import("effect/reactivity"),
      import("../../../../test/fakeEnvironment"),
    ]);
  const {
    AVAILABLE_CONNECTION_STATE,
    EnvironmentRegistry: { EnvironmentRegistry },
    EnvironmentSupervisor: { EnvironmentSupervisor },
    PrimaryConnectionRegistration,
    PrimaryConnectionTarget,
    connectionRegistrationCatalogEntry,
  } = connection;
  const target = new PrimaryConnectionTarget({
    environmentId: fixture.ENVIRONMENT_ID,
    label: "Notes environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
  });
  const entry = connectionRegistrationCatalogEntry(new PrimaryConnectionRegistration({ target }));
  const layer = Layer.effect(
    EnvironmentRegistry,
    Effect.gen(function* () {
      const lease = yield* fixture.fakeDriver.connect(entry);
      const state: SupervisorConnectionState = {
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        network: "online",
        phase: "connected",
      };
      const supervisor: typeof EnvironmentSupervisor.Service = {
        target,
        state: yield* SubscriptionRef.make(state),
        session: yield* SubscriptionRef.make(Option.some(lease.session)),
        prepared: yield* SubscriptionRef.make(Option.some(lease.prepared)),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      };
      const unused = () => Effect.die("The note picker does not call this registry method");
      return EnvironmentRegistry.of({
        entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
          new Map([[target.environmentId, entry]]),
        ),
        networkStatus: yield* SubscriptionRef.make<NetworkStatus>("online"),
        start: Effect.void,
        register: unused,
        relayGeneration: Effect.succeed(0),
        assertKnownAddress: unused,
        reconcilePlatform: unused,
        remove: unused,
        removeRoute: unused,
        reorderRoutes: unused,
        followServerLabel: unused,
        removeRelayEnvironments: unused,
        retryNow: unused,
        setEnabled: unused,
        setPinned: unused,
        setCompatibility: unused,
        state: unused,
        stateChanges: () => SubscriptionRef.changes(supervisor.state),
        run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        runStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      });
    }),
  );
  return { connectionAtomRuntime: Atom.runtime(layer) };
});

vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-06-12T18:10",
}));

function openNote(
  key: string,
  title: string,
  createdAt: string,
  extra: Partial<IssueListEntry> = {},
): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: PROJECT_ID,
    projectTitle: "Widgets",
    state: { category: "open", name: "Open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...extra,
  };
}

const checklist = openNote(
  "checklist",
  "Tighten the release checklist",
  "2026-06-12T18:08:00.000Z",
  { repository: "acme/widgets", attachmentCount: 2 },
);
const calendar = openNote("calendar", "Review the release calendar", "2026-06-12T18:09:00.000Z", {
  repository: "acme/widgets",
  attachmentCount: 1,
  state: { category: "open", name: "In progress" },
});
const onboarding = openNote(
  "onboarding",
  "Sketch the onboarding copy",
  "2026-06-12T18:05:00.000Z",
  {
    repository: "mayberuk/rucode",
    attachmentCount: 0,
  },
);
const unnamed = openNote("parking", "Confirm the parking plan", "2026-06-12T18:09:00.000Z");
const yesterday = openNote("agenda", "Review the meeting agenda", "2026-06-11T18:05:00.000Z", {
  repository: "mayberuk/rucode",
});
const earlier = openNote("poster", "Draft the workshop poster", "2026-06-07T18:05:00.000Z", {
  repository: "acme/widgets",
});
const done = openNote("done", "Finish the release checklist", "2026-06-12T18:05:00.000Z", {
  repository: "acme/archive",
  state: { category: "closed", name: "Done" },
  closedAt: "2026-06-12T18:05:00.000Z",
});

const rows = [earlier, calendar, yesterday, onboarding, done, checklist, unnamed];

const checklistRef = {
  environmentId: ENVIRONMENT_ID,
  projectId: PROJECT_ID,
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "checklist",
  title: "Tighten the release checklist",
};
const calendarRef = {
  ...checklistRef,
  key: "calendar",
  title: "Review the release calendar",
};

const issueAnswer = (
  entries: ReadonlyArray<IssueListEntry>,
  errors: IssueListResult["errors"] = [],
): IssueListResult => ({ entries, errors, viewers: {}, trackers: [], nextCursors: {} });

function setup() {
  appAtomRegistry.reset();
  const thread = {
    ...threadWithHistory("note-picker", 0),
    issues: [{ ...checklist, source: "manual" as const, linkedAt: checklist.createdAt }],
  };
  const environment = installFakeEnvironment([thread]);
  const onAttach = vi.fn<Parameters<typeof NotePicker>[0]["onAttach"]>();
  const onClose = vi.fn();
  return {
    onAttach,
    onClose,
    ui: (
      <AppAtomRegistryProvider>
        <div className="w-96 max-w-full">
          <NotePicker
            environmentId={ENVIRONMENT_ID}
            projectId={PROJECT_ID}
            onAttach={onAttach}
            onClose={onClose}
          />
        </div>
        <NoteCaptureDialogHost />
      </AppAtomRegistryProvider>
    ),
    [Symbol.dispose]: () => {
      appAtomRegistry.reset();
      environment[Symbol.dispose]();
    },
  };
}

const search = page.getByPlaceholder("Search notes", { exact: true });
const row = (title: string) => page.getByRole("option", { name: new RegExp(title) });
const attach = (count: number) =>
  page.getByRole("button", {
    name: count === 0 ? "Attach" : `Attach ${count} ${count === 1 ? "note" : "notes"}`,
    exact: true,
  });

it.each([
  ["t3-chat", "light"],
  ["t3-chat", "dark"],
  ["ocean", "dark"],
] as const)("shows ordered groups and attachment metadata in %s %s", async (theme, mode) => {
  using picker = setup();
  const root = document.documentElement;
  const previousTheme = root.dataset.themeId ?? "system";
  const wasDark = root.classList.contains("dark");
  applyThemePalette(theme, mode);
  root.classList.toggle("dark", mode === "dark");
  using _theme = {
    [Symbol.dispose]: () => {
      applyThemePalette(previousTheme, wasDark ? "dark" : "light");
      root.classList.toggle("dark", wasDark);
    },
  };
  const request = vi.fn((_input: IssueListInput) => Effect.succeed(issueAnswer(rows)));
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  expect(request).toHaveBeenCalledExactlyOnceWith({
    projectId: PROJECT_ID,
    state: "open",
    host: "notes",
    limit: 200,
    sort: "created",
  });
  const groups = screen.getByRole("group").elements();
  expect(
    groups.map((group) => group.querySelector("[data-slot=command-group-label]")?.textContent),
  ).toEqual(["Today · acme/widgets", "Today · mayberuk/rucode", "Today", "Earlier"]);
  expect(groups.map((group) => Array.from(group.querySelectorAll("[role=option]")))).toEqual(
    [
      ["Tighten the release checklist", "Review the release calendar"],
      ["Sketch the onboarding copy"],
      ["Confirm the parking plan"],
      ["Review the meeting agenda", "Draft the workshop poster"],
    ].map((titles) => titles.map((title) => row(title).element())),
  );
  expect(
    row(checklist.title).getByText("2 images · Open", { exact: true }).element(),
  ).toBeVisible();
  expect(
    row(calendar.title).getByText("1 image · In progress", { exact: true }).element(),
  ).toBeVisible();
  expect(row(onboarding.title).getByText("Open", { exact: true }).element()).toBeVisible();
  expect(row(unnamed.title).getByText("Open", { exact: true }).element()).toBeVisible();
  expect(row(done.title).query()).toBeNull();
  expect(screen.getByText("No open notes", { exact: true }).query()).toBeNull();
  expect(screen.getByText("No notes match", { exact: true }).query()).toBeNull();
  expect(screen.getByRole("button", { name: "Retry" }).query()).toBeNull();
});

it("keeps a typed space without ticking the highlighted note and matches words in any order", async () => {
  using picker = setup();
  const request = vi.fn(() => Effect.succeed(issueAnswer(rows)));
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  expect(search.element()).toHaveFocus();
  await userEvent.keyboard("release");
  await expect.element(row(calendar.title)).toBeVisible();
  await userEvent.keyboard(" ");
  expect(search.element()).toHaveValue("release ");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "false");
  await userEvent.keyboard("tighten");
  expect(search.element()).toHaveValue("release tighten");
  expect(screen.getByRole("option").elements()).toEqual([row(checklist.title).element()]);
  expect(attach(1).element()).toBeEnabled();
  expect(request).toHaveBeenCalledOnce();
});

it("toggles two notes with Tab, keeps focus, and attaches in selection order on Enter", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([calendar, checklist])),
  );
  await using _screen = await render(picker.ui);

  await expect.element(row(checklist.title)).toBeVisible();
  await userEvent.keyboard("{ArrowDown}{Tab}");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "true");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("{ArrowUp}{Tab}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "true");
  expect(attach(2).element()).toBeEnabled();
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("{Tab}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(row(calendar.title).element()).toHaveAttribute("aria-selected", "true");
  expect(attach(1).element()).toBeEnabled();
  await userEvent.keyboard("{Tab}{Enter}{Enter}");
  expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef, checklistRef]);
  expect(picker.onClose).toHaveBeenCalledOnce();
  expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
});

it("toggles on click and attaches a selected note that the current search hides", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([calendar, checklist])),
  );
  await using _screen = await render(picker.ui);

  await row(checklist.title).click();
  await row(calendar.title).click();
  expect(attach(2).element()).toBeEnabled();
  await row(checklist.title).click();
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  expect(search.element()).toHaveFocus();

  await userEvent.keyboard("tighten");
  expect(row(calendar.title).query()).toBeNull();
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "false");
  await attach(1).click();
  expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef]);
  expect(picker.onClose).toHaveBeenCalledOnce();
  expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
});

it.each(["Enter", "footer"] as const)(
  "attaches the highlighted note with %s when none is selected",
  async (action) => {
    using picker = setup();
    using _rpc = answerRpc(WS_METHODS.issuesList, () =>
      Effect.succeed(issueAnswer([calendar, checklist])),
    );
    await using _screen = await render(picker.ui);

    await expect.element(attach(1)).toBeEnabled();
    await userEvent.keyboard("{ArrowDown}");
    if (action === "Enter") await userEvent.keyboard("{Enter}");
    else await attach(1).click();

    expect(picker.onAttach).toHaveBeenCalledExactlyOnceWith([calendarRef]);
    expect(picker.onClose).toHaveBeenCalledOnce();
    expect(picker.onAttach).toHaveBeenCalledBefore(picker.onClose);
  },
);

it("closes on Escape without attaching any selected note", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  await using _screen = await render(picker.ui);

  await expect.element(attach(1)).toBeEnabled();
  await userEvent.keyboard("{Tab}{Escape}{Escape}");
  expect(row(checklist.title).element()).toHaveAttribute("aria-selected", "true");
  expect(picker.onAttach).not.toHaveBeenCalled();
  expect(picker.onClose).toHaveBeenCalledOnce();
});

it.each(["notes", "empty"] as const)(
  "shows the loading row until the list settles on %s",
  async (result) => {
    using picker = setup();
    const reply = Promise.withResolvers<IssueListResult>();
    using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.promise(() => reply.promise));
    await using screen = await render(picker.ui);

    const loading = screen.getByText("Loading notes", { exact: true });
    await expect.element(loading).toBeVisible();
    expect(row(checklist.title).query()).toBeNull();
    expect(screen.getByText("No open notes", { exact: true }).query()).toBeNull();
    expect(attach(0).element()).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(picker.onAttach).not.toHaveBeenCalled();
    expect(picker.onClose).not.toHaveBeenCalled();
    await act(() => reply.resolve(issueAnswer(result === "notes" ? [checklist] : [])));
    if (result === "notes") await expect.element(row(checklist.title)).toBeVisible();
    else await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
    expect(loading.query()).toBeNull();
  },
);

it("offers New note when the project only has done notes and opens quick capture", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([done])));
  await using screen = await render(picker.ui);

  await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
  expect(screen.getByText("No notes match", { exact: true }).query()).toBeNull();
  expect(attach(0).element()).toBeDisabled();
  const newNote = screen.getByRole("button", { name: "New note", exact: true });
  await userEvent.tab();
  expect(newNote.element()).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  const capture = page.getByRole("dialog", { name: "New note", exact: true });
  await expect.element(capture).toBeVisible();
  expect(picker.onAttach).not.toHaveBeenCalled();
  await capture.getByRole("button", { name: "Close", exact: true }).first().click();
});

it("keeps a query with no matches and re-enables attach when the query is cleared", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([checklist])));
  await using screen = await render(picker.ui);

  await expect.element(attach(1)).toBeEnabled();
  await userEvent.keyboard("release absent");
  expect(search.element()).toHaveValue("release absent");
  expect(screen.getByText("No notes match", { exact: true }).element()).toBeVisible();
  expect(screen.getByRole("button", { name: "New note", exact: true }).query()).toBeNull();
  expect(attach(0).element()).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(picker.onAttach).not.toHaveBeenCalled();
  expect(picker.onClose).not.toHaveBeenCalled();
  await search.fill("");
  await expect.element(row(checklist.title)).toBeVisible();
  expect(attach(1).element()).toBeEnabled();
});

it.each(["notes", "error"] as const)(
  "retries a failed request once and settles on %s",
  async (result) => {
    using picker = setup();
    const reply = Promise.withResolvers<void>();
    const firstError = new IssueOperationError({ operation: "list", detail: "Notes unavailable" });
    const secondError = new IssueOperationError({
      operation: "list",
      detail: "Notes still unavailable",
    });
    const request = vi
      .fn<(input: IssueListInput) => Effect.Effect<IssueListResult, IssueOperationError>>()
      .mockReturnValueOnce(Effect.fail(firstError))
      .mockReturnValueOnce(
        Effect.promise(() => reply.promise).pipe(
          Effect.andThen(
            result === "notes"
              ? Effect.succeed(issueAnswer([checklist]))
              : Effect.fail(secondError),
          ),
        ),
      );
    using _rpc = answerRpc(WS_METHODS.issuesList, request);
    await using screen = await render(picker.ui);

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Issue operation list failed: Notes unavailable");
    expect(attach(0).element()).toBeDisabled();
    const retry = screen.getByRole("button", { name: "Retry", exact: true });
    await act(() => {
      const button = retry.element() as HTMLButtonElement;
      button.click();
      button.click();
    });
    await expect.element(screen.getByText("Loading notes", { exact: true })).toBeVisible();
    expect(request).toHaveBeenCalledTimes(2);
    await act(() => reply.resolve());
    if (result === "notes") {
      await expect.element(row(checklist.title)).toBeVisible();
      expect(screen.getByRole("alert").query()).toBeNull();
    } else {
      await expect
        .element(screen.getByRole("alert"))
        .toHaveTextContent("Issue operation list failed: Notes still unavailable");
      expect(retry.element()).toBeEnabled();
    }
  },
);

it("retries a folder error returned with an empty list", async () => {
  using picker = setup();
  const request = vi
    .fn((_input: IssueListInput) => Effect.succeed(issueAnswer([checklist])))
    .mockReturnValueOnce(
      Effect.succeed(
        issueAnswer(
          [],
          [
            {
              projectId: PROJECT_ID,
              projectTitle: "Widgets",
              message: "Unable to read the notes folder",
            },
          ],
        ),
      ),
    );
  using _rpc = answerRpc(WS_METHODS.issuesList, request);
  await using screen = await render(picker.ui);

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Unable to read the notes folder");
  await screen.getByRole("button", { name: "Retry", exact: true }).click();
  await expect.element(row(checklist.title)).toBeVisible();
  expect(request).toHaveBeenCalledTimes(2);
});

it("shows the keyboard hints and a plain Attach while nothing can be attached", async () => {
  using picker = setup();
  using _rpc = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([])));
  await using screen = await render(picker.ui);

  await expect.element(screen.getByText("No open notes", { exact: true })).toBeVisible();
  const footer = screen.getByRole("button", { name: "Attach", exact: true });
  await expect.element(footer).toBeDisabled();
  const hints = footer.element().closest('[data-slot="command-footer"]')?.textContent ?? "";
  expect(hints).toContain("TabSelect");
  expect(hints).toContain("↑↓Move");
  expect(hints).toContain("EscClose");
});

it("shows Untitled note, not the id, for a note without a title", async () => {
  using picker = setup();
  const id = "2026-12-01-ab12cd34";
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([openNote(id, id, "2026-06-12T18:08:00.000Z", {})])),
  );
  await using screen = await render(picker.ui);

  await expect.element(row("Untitled note")).toBeVisible();
  expect(screen.getByText(id).query()).toBeNull();
});

function rgba(color: string): [number, number, number, number] {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  context.fillStyle = color;
  context.clearRect(0, 0, 1, 1);
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  return [r!, g!, b!, a! / 255];
}

function contrastRatio(foreground: string, background: string): number {
  const [br, bg, bb, ba] = rgba(background);
  const [fr, fg, fb, fa] = rgba(foreground);
  const over = (top: number, bottom: number, alpha: number) => top * alpha + bottom * (1 - alpha);
  const luminance = (channels: ReadonlyArray<number>) => {
    const [r, g, b] = channels.map((channel) => {
      const unit = channel / 255;
      return unit <= 0.03928 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const surface = [br, bg, bb].map((channel) => over(channel, 0, ba));
  const text = [fr, fg, fb].map((channel, index) => over(channel, surface[index]!, fa));
  const [light, dark] = [luminance(text), luminance(surface)].toSorted((a, b) => b - a);
  return (light! + 0.05) / (dark! + 0.05);
}

it("keeps the highlighted Untitled note row readable in Ember dark", async () => {
  using picker = setup();
  const root = document.documentElement;
  const previousTheme = root.dataset.themeId ?? "system";
  const wasDark = root.classList.contains("dark");
  applyThemePalette("ember", "dark");
  root.classList.add("dark");
  using _theme = {
    [Symbol.dispose]: () => {
      applyThemePalette(previousTheme, wasDark ? "dark" : "light");
      root.classList.toggle("dark", wasDark);
    },
  };
  const id = "2026-12-01-ab12cd34";
  using _rpc = answerRpc(WS_METHODS.issuesList, () =>
    Effect.succeed(issueAnswer([openNote(id, id, "2026-06-12T18:08:00.000Z", {})])),
  );
  await using _screen = await render(picker.ui);

  const option = row("Untitled note");
  await expect.element(option).toHaveAttribute("data-active", "true");
  const surface = getComputedStyle(option.element()).backgroundColor;
  const title = option.getByText("Untitled note", { exact: true }).element();
  const meta = option.getByText("Open", { exact: true }).element();
  expect(contrastRatio(getComputedStyle(title).color, surface)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(getComputedStyle(meta).color, surface)).toBeGreaterThanOrEqual(4.5);
});
