import "~/index.css";

import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { TooltipProvider } from "../ui/tooltip";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { ComposerSurface } from "./ComposerSurface";
import { useThreadHandoffBannerItem } from "./ThreadHandoffBanner";

type Shell = Pick<EnvironmentThreadShell, "id" | "environmentId" | "handoff" | "linkOrigin"> &
  Partial<Pick<EnvironmentThreadShell, "handoffLeftOut">>;

const environmentId = EnvironmentId.make("desktop");
const nextEnvironmentId = EnvironmentId.make("workstation");
const leftOutPath = ".claude/docs/runbooks";
const origin = {
  sessionId: "linked-session",
  label: "MacBook Pro",
  access: "full-access",
} as const;
const movedTitle = "Moved here from MacBook Pro";
const pendingHandoff = {
  state: "pending",
  handoffId: "next-move",
  environmentId: nextEnvironmentId,
  label: "Workstation",
} as const;
const connectedEnvironments = Atom.make<ReadonlyArray<EnvironmentId>>([environmentId]);

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useConnectedEnvironmentIds: () => useAtomValue(connectedEnvironments),
}));

function movedThread(overrides: Partial<Shell> = {}): Shell {
  return {
    id: ThreadId.make("thread:import:chat"),
    environmentId,
    handoff: null,
    linkOrigin: origin,
    handoffLeftOut: { paths: [leftOutPath], total: 1 },
    ...overrides,
  };
}

function Composer({
  shell,
  withOtherNotice = false,
}: {
  shell: Shell | null;
  withOtherNotice?: boolean;
}) {
  const handoffItem = useThreadHandoffBannerItem(shell);
  return (
    <ComposerSurface.Shell className="mt-24">
      <ComposerBannerStack
        items={[
          ...(withOtherNotice
            ? [{ id: "other", variant: "info" as const, icon: null, title: "Other notice" }]
            : []),
          ...(handoffItem === null ? [] : [handoffItem]),
        ]}
      />
    </ComposerSurface.Shell>
  );
}

function setup() {
  const registry = AtomRegistry.make();
  return {
    view: (shell: Shell | null, withOtherNotice = false) => (
      <RegistryContext.Provider value={registry}>
        <TooltipProvider>
          <Composer shell={shell} withOtherNotice={withOtherNotice} />
        </TooltipProvider>
      </RegistryContext.Provider>
    ),
    disconnect: () => act(() => registry.set(connectedEnvironments, [])),
    reconnect: () => act(() => registry.set(connectedEnvironments, [environmentId])),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const bannerSelector = "[data-slot=composer-banner]";
const descriptionSelector = `${bannerSelector} span.grow.truncate`;

it("shows the info notice and singular mock copy for one path", async () => {
  using env = setup();
  await using screen = await render(env.view(movedThread()));

  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();
  expect(screen.container.querySelector("[data-composer-banner-surface]")).toHaveAttribute(
    "data-variant",
    "info",
  );
  expect(screen.container.querySelector(descriptionSelector)?.textContent).toBe(
    "Left out .claude/docs/runbooks: it has its own Git history.",
  );
  expect(screen.container.querySelector(`[title="${leftOutPath}"]`)).toHaveTextContent(leftOutPath);
  await expect.element(screen.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
});

it.each([
  [["alpha", "beta"], "Left out alpha and beta: each has its own Git history."],
  [["alpha", "beta", "gamma"], "Left out alpha, beta, and gamma: each has its own Git history."],
] as const)("names every path in a list of %j", async (paths, description) => {
  using env = setup();
  await using screen = await render(
    env.view(movedThread({ handoffLeftOut: { paths, total: paths.length } })),
  );

  expect(screen.container.querySelector(descriptionSelector)?.textContent).toBe(description);
  expect(
    [...screen.container.querySelectorAll(`${descriptionSelector} [title]`)].map((path) =>
      path.getAttribute("title"),
    ),
  ).toEqual(paths);
  expect(screen.container.querySelector("[data-slot=tooltip-trigger]")).toBeNull();
});

it("uses the active locale's conjunction between paths", async () => {
  using env = setup();
  const shell = movedThread({ handoffLeftOut: { paths: ["alpha", "beta", "gamma"], total: 3 } });
  const view = (locale: string) => (
    <GTProvider locale={locale} translations={{}}>
      {env.view(shell)}
    </GTProvider>
  );
  await using screen = await render(view("en"));

  await screen.rerender(view("fr"));
  expect(screen.container.querySelector(descriptionSelector)?.textContent).toContain(
    "alpha, beta et gamma",
  );
  await screen.rerender(view("en"));
});

it("shows one more when the fourth path crosses the inline limit", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  using env = setup();
  await using screen = await render(
    env.view(movedThread({ handoffLeftOut: { paths: ["a", "b", "c", "d"], total: 4 } })),
  );

  expect(screen.container.querySelector(descriptionSelector)?.textContent).toBe(
    "Left out a, b, c, and 1 more: each has its own Git history.",
  );
  const count = screen.getByRole("button", { name: "and 1 more", exact: true });
  const tooltip = page.getByRole("tooltip");
  await count.hover();
  await expect.element(tooltip.getByRole("listitem").nth(3)).toHaveTextContent("d");
  await expect.element(count).toHaveAttribute("aria-describedby", tooltip.element().id);
});

it("reveals the 20 stored paths for a total of 25 from the compact row's details", async () => {
  const paths = Array.from({ length: 20 }, (_, index) => `repo-${index + 1}`);
  using env = setup();
  await using screen = await render(
    env.view(movedThread({ handoffLeftOut: { paths, total: 25 } })),
  );

  expect(screen.container.querySelector(descriptionSelector)?.textContent).toBe(
    "Left out repo-1, repo-2, repo-3, and 22 more: each has its own Git history.",
  );
  await screen.getByRole("button", { name: `Show details: ${movedTitle}`, exact: true }).click();
  await page
    .getByLabelText("Notice details")
    .getByRole("button", { name: "and 22 more", exact: true })
    .hover();
  const tooltip = page.getByRole("tooltip");
  await expect.element(tooltip).toBeVisible();
  const listedPaths = tooltip.getByRole("listitem").elements();
  expect(listedPaths.map((item) => item.textContent)).toEqual(paths);
  expect(listedPaths.map((item) => item.querySelector("[title]")?.getAttribute("title"))).toEqual(
    paths,
  );
});

it("shows no notice until the shell loads", async () => {
  using env = setup();
  await using screen = await render(env.view(null));
  expect(screen.container.querySelector(bannerSelector)).toBeNull();

  await screen.rerender(env.view(movedThread()));
  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();
});

it.each([
  ["no field from an older peer", undefined],
  ["a null field mapped from an older peer", null],
  ["an empty list", { paths: [], total: 0 }],
  ["an empty stored list with a nonzero count", { paths: [], total: 4 }],
] as const)("preserves the other banner with %s", async (_case, handoffLeftOut) => {
  using env = setup();
  await using screen = await render(env.view(movedThread({ handoffLeftOut }), true));

  expect(screen.container.querySelectorAll(bannerSelector)).toHaveLength(1);
  await expect.element(screen.getByText("Other notice", { exact: true })).toBeVisible();
});

it("shows existing move behavior for a thread imported from an older peer", async () => {
  using env = setup();
  await using screen = await render(
    env.view(movedThread({ handoffLeftOut: null, handoff: pendingHandoff })),
  );
  await expect.element(screen.getByText("Moving to Workstation when this turn ends")).toBeVisible();

  await screen.rerender(env.view(movedThread({ handoffLeftOut: null })));
  expect(screen.container.querySelector(bannerSelector)).toBeNull();
});

it.each([
  [movedThread(), "Left out .claude/docs/runbooks: it has its own Git history.", null],
  [movedThread({ handoffLeftOut: null }), undefined, "replacement/repo"],
] as const)(
  "keeps the cached shell's notice during disconnect and uses the next loaded shell",
  async (cached, cachedDescription, nextPath) => {
    using env = setup();
    await using screen = await render(env.view(cached));
    await env.disconnect();

    const description = () => screen.container.querySelector(descriptionSelector)?.textContent;
    expect(description()).toBe(cachedDescription);
    expect(screen.container.querySelectorAll(bannerSelector)).toHaveLength(
      cachedDescription ? 1 : 0,
    );
    expect(screen.container.querySelector('[role="alert"], [role="progressbar"]')).toBeNull();

    await env.reconnect();
    await screen.rerender(
      env.view(movedThread({ handoffLeftOut: nextPath ? { paths: [nextPath], total: 1 } : null })),
    );
    expect(description()).toBe(
      nextPath ? "Left out replacement/repo: it has its own Git history." : undefined,
    );
  },
);

it.each([null, { ...origin, label: "" }])("uses the fallback title for %j", async (linkOrigin) => {
  using env = setup();
  await using screen = await render(env.view(movedThread({ linkOrigin })));

  await expect
    .element(screen.getByText("Moved here from another machine", { exact: true }))
    .toBeVisible();
});

it.each([
  [pendingHandoff, "Moving to Workstation when this turn ends"],
  [{ ...pendingHandoff, state: "departing" }, "Moving to Workstation…"],
  [
    { ...pendingHandoff, state: "departed", threadId: ThreadId.make("thread:import:there") },
    "This thread continues on Workstation",
  ],
  [
    { ...pendingHandoff, state: "failed", lastError: "Workstation refused the move" },
    "Could not move to Workstation",
  ],
] as const)("shows the %j move notice until the handoff clears", async (handoff, title) => {
  using env = setup();
  await using screen = await render(env.view(movedThread({ handoff })));

  await expect.element(screen.getByText(title, { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain(movedTitle);

  await screen.rerender(env.view(movedThread()));
  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain(title);
});

it("shows the move before adoption and shows the left-out paths after adoption", async () => {
  const restricted = { ...origin, access: "approval-required" } as const;
  const adoptionTitle = "This thread was moved here over a limited link";
  using env = setup();
  await using screen = await render(
    env.view(movedThread({ linkOrigin: restricted, handoff: pendingHandoff })),
  );
  await expect.element(screen.getByText("Moving to Workstation when this turn ends")).toBeVisible();
  expect(screen.container.textContent).not.toContain(adoptionTitle);
  expect(screen.container.textContent).not.toContain(movedTitle);

  await screen.rerender(env.view(movedThread({ linkOrigin: restricted })));
  await expect.element(screen.getByText(adoptionTitle, { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain(movedTitle);

  await screen.rerender(env.view(movedThread({ linkOrigin: { ...restricted, adopted: true } })));
  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain(adoptionTitle);
});

it("remembers each dismissal independently across threads and environments until reload", async () => {
  const original = movedThread();
  const otherThread = movedThread({ id: ThreadId.make("thread:import:other") });
  const otherMachine = movedThread({ environmentId: nextEnvironmentId });
  using env = setup();
  await using screen = await render(env.view(original));

  await screen.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect.element(screen.getByText(movedTitle, { exact: true })).not.toBeInTheDocument();
  expect(screen.container.querySelector(bannerSelector)).toBeNull();

  await screen.rerender(env.view(otherThread));
  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: "Dismiss", exact: true }).click();
  await screen.rerender(env.view(otherMachine));
  await expect.element(screen.getByText(movedTitle, { exact: true })).toBeVisible();

  await screen.unmount();
  await using reopened = await render(env.view(original));
  expect(reopened.container.querySelector(bannerSelector)).toBeNull();
  await reopened.rerender(env.view(otherThread));
  expect(reopened.container.querySelector(bannerSelector)).toBeNull();

  await reopened.unmount();
  using fresh = setup();
  await using reloaded = await render(fresh.view(original));
  await expect.element(reloaded.getByText(movedTitle, { exact: true })).toBeVisible();
});

it("keeps both dismissals when two composers dismiss in the same update", async () => {
  const first = movedThread();
  const second = movedThread({ id: ThreadId.make("thread:import:other") });
  using env = setup();
  await using screen = await render(
    <>
      {env.view(first)}
      {env.view(second)}
    </>,
  );
  const buttons = screen.getByRole("button", { name: "Dismiss", exact: true });
  await expect.element(buttons).toHaveLength(2);

  await act(() => {
    for (const button of buttons.elements()) (button as HTMLButtonElement).click();
  });

  expect(screen.container.querySelectorAll(bannerSelector)).toHaveLength(0);
});
