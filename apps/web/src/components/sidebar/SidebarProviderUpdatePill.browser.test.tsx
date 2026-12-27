import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarProviderUpdatePill } from "./SidebarProviderUpdatePill";

const state = vi.hoisted(() => ({ providers: [] as ServerProvider[] }));
const atoms = vi.hoisted(() => ({ live: {}, ignoringCheckedAt: {} }));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: ((atom: never) =>
      atom === atoms.live || atom === atoms.ignoringCheckedAt
        ? state.providers
        : actual.useAtomValue(atom)) as typeof actual.useAtomValue,
  };
});
vi.mock("../../state/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/server")>()),
  primaryServerProvidersAtom: atoms.live,
  primaryServerProvidersIgnoringCheckedAtAtom: atoms.ignoringCheckedAt,
}));

const checkedAt = "2026-10-19T03:00:00.000Z";

function provider(status: "running" | "succeeded" | "failed"): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("claude"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "2.1.303",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    updateState: {
      status,
      startedAt: checkedAt,
      finishedAt: status === "running" ? null : "2026-10-19T04:00:00.000Z",
      message: status === "failed" ? "Update failed." : "Provider updated.",
      output: null,
    },
  };
}

function setup(providers: ServerProvider[]) {
  state.providers = providers;
}

const pill = () => (
  <SidebarProvider rail>
    <SidebarProviderUpdatePill />
  </SidebarProvider>
);
const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));

// Fake timers move past the exit before any real transitionend can fire, like a skipped or
// cancelled transition in the app.
describe("SidebarProviderUpdatePill exit", () => {
  it("replaces a finished update's spinner with success, then dismisses it", async () => {
    await page.viewport(1280, 800);
    setup([provider("running")]);
    await using screen = await render(pill());
    using _timers = fakeTimers();
    expect(screen.container.querySelector('[role="status"]')).not.toBeNull();

    setup([provider("succeeded")]);
    await screen.rerender(pill());
    await advance(180);
    expect(screen.container.querySelector('button[aria-label^="Claude updated"]')).not.toBeNull();
    expect(screen.container.querySelector('[role="status"]')).toBeNull();

    await advance(3_000);
    await advance(180);
    expect(screen.container.querySelector("button")).toBeNull();
  });
});
