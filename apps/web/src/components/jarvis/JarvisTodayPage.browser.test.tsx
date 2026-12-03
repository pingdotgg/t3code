import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  JarvisError,
  ThreadId,
  type JarvisStartTodayResult,
  type JarvisStatus,
  type JarvisToday,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { JarvisTodayPage } from "./JarvisTodayPage";

const mocks = vi.hoisted(() => ({
  primary: vi.fn<() => EnvironmentId | null>(),
  query: vi.fn<typeof import("./useJarvisToday").useJarvisToday>(),
  refresh: vi.fn<() => void>(),
  permission: vi.fn<(environmentId: EnvironmentId | null) => Atom.Atom<boolean>>(),
  start:
    vi.fn<
      (
        registry: unknown,
        request: { environmentId: EnvironmentId; input: Record<string, never> },
      ) => Effect.Effect<JarvisStartTodayResult, JarvisError>
    >(),
}));

vi.mock(import("../../state/environments"), () => ({
  usePrimaryEnvironmentId: mocks.primary,
}));

vi.mock(import("./useJarvisToday"), () => ({
  useJarvisToday: mocks.query,
}));

vi.mock(import("../../rpc/jarvis"), () => ({
  startJarvisToday: {
    label: "test:jarvis:start-today",
    permissionAtom: mocks.permission,
    requiredScopes: () => [AuthOrchestrationOperateScope],
    run: mocks.start,
  },
}));

const primary = EnvironmentId.make("primary");
const todayThread = ThreadId.make("today-thread");
const startedThread = ThreadId.make("started-thread");
const startLabel = "Open today's thread";

function setup({ canOperate = true }: { canOperate?: boolean } = {}) {
  mocks.primary.mockReset().mockReturnValue(primary);
  mocks.query.mockReset();
  mocks.refresh.mockReset();
  mocks.permission.mockReset().mockReturnValue(Atom.make(canOperate));
  mocks.start
    .mockReset()
    .mockReturnValue(Effect.succeed({ threadId: startedThread, created: true }));

  const snapshot = (data: JarvisToday | null, error: string | null = null) => {
    mocks.query.mockReturnValue({
      data,
      error,
      refresh: mocks.refresh,
      dataUpdatedAt: 0,
      failure: null,
      isPending: data === null && error === null,
      isSuccess: data !== null && error === null,
    });
  };
  snapshot(null);
  return { snapshot };
}

function today(
  threadId: ThreadId | null = null,
  status: JarvisStatus = { availability: "ready", detail: null },
): JarvisToday {
  return {
    environmentId: primary,
    day: "2026-11-30",
    today: threadId,
    previous: [],
    morning: null,
    status,
  };
}

function pendingStart() {
  const request = Promise.withResolvers<Effect.Effect<JarvisStartTodayResult, JarvisError>>();
  mocks.start.mockReturnValueOnce(Effect.promise(() => request.promise).pipe(Effect.flatten));
  return request;
}

it("replaces the Jarvis URL immediately when today already exists", async () => {
  const { snapshot } = setup();
  snapshot(today(todayThread, { availability: "disabled", detail: null }));
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/today-thread"),
  );
  expect(screen.router!.history.canGoBack()).toBe(false);
  expect(mocks.query).toHaveBeenCalledWith(primary);
  expect(mocks.start).not.toHaveBeenCalled();
});

it("waits quietly for the first snapshot and then opens its thread", async () => {
  const { snapshot } = setup();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

  await expect.element(screen.getByRole("status")).toHaveTextContent("Loading Jarvis…");
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  expect(screen.container.querySelector("[data-slot=spinner]")).toBeNull();
  expect(screen.router!.state.location.pathname).toBe("/jarvis");

  snapshot(today(todayThread));
  await screen.rerender(<JarvisTodayPage />);

  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/today-thread"),
  );
  expect(mocks.start).not.toHaveBeenCalled();
});

it("settles to the start offer with an empty history and opens the newly created thread", async () => {
  const { snapshot } = setup();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

  snapshot(today());
  await screen.rerender(<JarvisTodayPage />);
  await expect.element(screen.getByText("Today's thread isn't open yet.")).toBeVisible();
  const open = screen.getByRole("button", { name: startLabel });
  await open.click();

  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/started-thread"),
  );
  expect(screen.router!.history.canGoBack()).toBe(false);
  expect(mocks.start).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
    environmentId: primary,
    input: {},
  });
});

it.each(["The watcher stopped.", null])(
  "offers start while the watcher is down with detail %s and opens a thread already created",
  async (detail) => {
    const { snapshot } = setup();
    snapshot(today(null, { availability: "watcher-down", detail }));
    mocks.start.mockReturnValueOnce(Effect.succeed({ threadId: startedThread, created: false }));
    await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

    if (detail !== null) await expect.element(screen.getByText(detail)).toBeVisible();
    await screen.getByRole("button", { name: startLabel }).click();

    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/primary/started-thread"),
    );
  },
);

it("shows the Jarvis error inline and starts on retry", async () => {
  const { snapshot } = setup();
  snapshot(today());
  mocks.start.mockReturnValueOnce(
    Effect.fail(
      new JarvisError({
        reason: "launch-failed",
        detail: "Claude is offline.",
      }),
    ),
  );
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  const open = screen.getByRole("button", { name: startLabel });

  await open.click();

  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent("Today's Jarvis thread couldn't be started. Claude is offline.");
  await expect.element(open).toBeEnabled();
  expect(screen.router!.state.location.pathname).toBe("/jarvis");

  await open.click();

  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/started-thread"),
  );
  expect(mocks.start).toHaveBeenCalledTimes(2);
});

it.each([
  {
    availability: "disabled",
    sentence: "Jarvis is off in this environment's settings.",
    detail: "Jarvis is off in this environment's settings.",
  },
  {
    availability: "not-installed",
    sentence: "Jarvis isn't installed where this environment expects it.",
    detail: "The Jarvis executable is missing.",
  },
  {
    availability: "needs-update",
    sentence: "Jarvis needs updating before RuCode can use it.",
    detail: null,
  },
] as const)(
  "settles to the owner message for $availability without a start action",
  async ({ availability, sentence, detail }) => {
    const { snapshot } = setup();
    await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

    snapshot(today(null, { availability, detail }));
    await screen.rerender(<JarvisTodayPage />);

    await expect.element(screen.getByText(sentence, { exact: true })).toBeVisible();
    expect(screen.getByText(sentence, { exact: true }).all()).toHaveLength(1);
    if (detail !== null && detail !== sentence) {
      await expect.element(screen.getByText(detail, { exact: true })).toBeVisible();
    }
    await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  },
);

it("retries a first-snapshot failure and settles to the new snapshot", async () => {
  const { snapshot } = setup();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

  snapshot(null, "Connection dropped.");
  await screen.rerender(<JarvisTodayPage />);
  await expect.element(screen.getByText("I can't reach this environment right now.")).toBeVisible();
  await screen.getByRole("button", { name: "Try again" }).click();
  expect(mocks.refresh).toHaveBeenCalledTimes(1);
  expect(mocks.start).not.toHaveBeenCalled();

  snapshot(today());
  await screen.rerender(<JarvisTodayPage />);
  await expect.element(screen.getByRole("button", { name: startLabel })).toBeEnabled();
  await expect.element(screen.getByRole("button", { name: "Try again" })).not.toBeInTheDocument();
});

it("explains the disabled start action on keyboard focus and cannot activate it", async () => {
  const { snapshot } = setup({ canOperate: false });
  snapshot(today());
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  const open = screen.getByRole("button", { name: startLabel });

  await expect.element(open).toBeDisabled();
  await userEvent.tab();
  await expect.element(open).toHaveFocus();
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("You need permission to operate this environment.");
  await expect
    .element(open)
    .toHaveAccessibleDescription("You need permission to operate this environment.");
  await userEvent.keyboard("{Enter}");

  expect(mocks.permission).toHaveBeenCalledWith(primary);
  expect(mocks.start).not.toHaveBeenCalled();
});

it("explains the disabled start action on hover", async () => {
  const { snapshot } = setup({ canOperate: false });
  snapshot(today());
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  const open = screen.getByRole("button", { name: startLabel });

  await userEvent.hover(open);
  await expect
    .element(page.getByRole("tooltip"))
    .toHaveTextContent("You need permission to operate this environment.");
  expect(mocks.start).not.toHaveBeenCalled();
});

it("shows how to reach Jarvis without a primary environment", async () => {
  setup();
  mocks.primary.mockReturnValue(null);
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });

  await expect.element(screen.getByText("Connect an environment to open Jarvis.")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
  expect(mocks.query).toHaveBeenCalledWith(null);
});

it("blocks duplicate starts in flight and still opens today's thread after an interruption", async () => {
  const { snapshot } = setup();
  snapshot(today());
  const request = pendingStart();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  const open = screen.getByRole("button", { name: startLabel });
  const button = open.element() as HTMLButtonElement;

  await act(() => {
    button.click();
    button.click();
  });

  await expect.element(open).toBeDisabled();
  expect(mocks.start).toHaveBeenCalledTimes(1);

  request.resolve(Effect.interrupt);
  await expect.element(open).toBeEnabled();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(screen.router!.state.location.pathname).toBe("/jarvis");

  snapshot(today(todayThread));
  await screen.rerender(<JarvisTodayPage />);

  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/today-thread"),
  );
  expect(mocks.start).toHaveBeenCalledTimes(1);
});

it("keeps the streamed thread when the command resolves afterward", async () => {
  const { snapshot } = setup();
  snapshot(today());
  const request = pendingStart();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  await screen.getByRole("button", { name: startLabel }).click();

  snapshot(today(todayThread));
  await screen.rerender(<JarvisTodayPage />);
  await vi.waitFor(() =>
    expect(screen.router!.state.location.pathname).toBe("/primary/today-thread"),
  );

  await act(() => request.resolve(Effect.succeed({ threadId: startedThread, created: true })));

  expect(screen.router!.state.location.pathname).toBe("/primary/today-thread");
});

it("drops the old environment's pending start when the primary environment changes", async () => {
  const { snapshot } = setup();
  snapshot(today());
  const request = pendingStart();
  await using screen = await render(<JarvisTodayPage />, { router: "/jarvis" });
  await screen.getByRole("button", { name: startLabel }).click();

  const other = EnvironmentId.make("other");
  mocks.primary.mockReturnValue(other);
  snapshot({ ...today(), environmentId: other });
  await screen.rerender(<JarvisTodayPage />);
  await act(() => request.resolve(Effect.succeed({ threadId: startedThread, created: true })));

  await expect.element(screen.getByRole("button", { name: startLabel })).toBeEnabled();
  expect(mocks.query).toHaveBeenLastCalledWith(other);
  expect(screen.router!.state.location.pathname).toBe("/jarvis");
});
