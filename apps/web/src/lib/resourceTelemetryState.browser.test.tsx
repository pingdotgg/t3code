import { RegistryContext } from "@effect/atom-react";
import { AuthDiagnosticsReadScope, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ResourceTelemetryDiagnostics } from "../components/settings/ResourceTelemetryDiagnostics";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";
import { useProcessResourceHistory } from "./resourceTelemetryState";

const environmentId = EnvironmentId.make("local");

interface TrackedAtomStats {
  active: number;
  mounts: number;
  lastWindowMs: number | null;
}

function makeTrackedAtomFamily(stats: TrackedAtomStats) {
  const atoms = new Map<string, Atom.Atom<AsyncResult.AsyncResult<never, never>>>();
  return (target: { readonly input?: { readonly windowMs?: number } }) => {
    const windowMs = target.input?.windowMs ?? null;
    const key = String(windowMs ?? "default");
    let atom = atoms.get(key);
    if (atom === undefined) {
      atom = Atom.make((get) => {
        stats.active += 1;
        stats.mounts += 1;
        stats.lastWindowMs = windowMs;
        get.addFinalizer(() => {
          stats.active -= 1;
        });
        return AsyncResult.initial<never, never>(true);
      }).pipe(Atom.setIdleTTL(0));
      atoms.set(key, atom);
    }
    return atom;
  };
}

function stubDiagnosticsAtoms() {
  const registry = AtomRegistry.make();
  const sessionAtom = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthDiagnosticsReadScope],
    }),
  );
  const resourceTelemetry: TrackedAtomStats = { active: 0, mounts: 0, lastWindowMs: null };
  const resourceTelemetryHistory: TrackedAtomStats = { active: 0, mounts: 0, lastWindowMs: null };
  const processResourceHistory: TrackedAtomStats = { active: 0, mounts: 0, lastWindowMs: null };

  const spies = [
    vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom as never),
    vi
      .spyOn(serverEnvironment, "resourceTelemetry")
      .mockImplementation(makeTrackedAtomFamily(resourceTelemetry) as never),
    vi
      .spyOn(serverEnvironment, "resourceTelemetryHistory")
      .mockImplementation(makeTrackedAtomFamily(resourceTelemetryHistory) as never),
    vi
      .spyOn(serverEnvironment, "processResourceHistory")
      .mockImplementation(makeTrackedAtomFamily(processResourceHistory) as never),
  ];

  return {
    registry,
    stats: {
      resourceTelemetry,
      resourceTelemetryHistory,
      processResourceHistory,
    },
    [Symbol.dispose]() {
      for (const spy of spies) spy.mockRestore();
      registry.dispose();
    },
  };
}

function DiagnosticsTelemetryHarness({ windowMs }: { readonly windowMs: number }) {
  useProcessResourceHistory({ windowMs, bucketMs: 15_000 }, environmentId);
  return <ResourceTelemetryDiagnostics environmentId={environmentId} />;
}

describe("diagnostics telemetry visibility pausing", () => {
  it("pauses live telemetry and history polling while hidden and resumes with preserved windows", async () => {
    let visibilityState: DocumentVisibilityState = "visible";
    using _visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibilityState);
    using env = stubDiagnosticsAtoms();

    await using _screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <DiagnosticsTelemetryHarness windowMs={5 * 60_000} />
      </RegistryContext.Provider>,
      { router: false },
    );

    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);
    expect(env.stats.processResourceHistory.active).toBe(1);
    expect(env.stats.processResourceHistory.lastWindowMs).toBe(5 * 60_000);

    // Switch the native telemetry timeline to 5m so we verify selected window state survives hide/show.
    await page.getByRole("button", { name: "5m" }).click();
    expect(env.stats.resourceTelemetryHistory.lastWindowMs).toBe(5 * 60_000);

    // Losing focus while still visible (e.g. second monitor) must keep diagnostics live.
    await act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);
    expect(env.stats.processResourceHistory.active).toBe(1);

    // Hiding the document must drop live telemetry and both 5s history pollers immediately.
    visibilityState = "hidden";
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(env.stats.resourceTelemetry.active).toBe(0);
    expect(env.stats.resourceTelemetryHistory.active).toBe(0);
    expect(env.stats.processResourceHistory.active).toBe(0);

    const mountsWhileHidden = {
      resourceTelemetry: env.stats.resourceTelemetry.mounts,
      resourceTelemetryHistory: env.stats.resourceTelemetryHistory.mounts,
      processResourceHistory: env.stats.processResourceHistory.mounts,
    };

    // Returning to visible must re-subscribe all three with the preserved 5m windows.
    visibilityState = "visible";
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);
    expect(env.stats.processResourceHistory.active).toBe(1);
    expect(env.stats.resourceTelemetry.mounts).toBe(mountsWhileHidden.resourceTelemetry + 1);
    expect(env.stats.resourceTelemetryHistory.mounts).toBe(
      mountsWhileHidden.resourceTelemetryHistory + 1,
    );
    expect(env.stats.processResourceHistory.mounts).toBe(
      mountsWhileHidden.processResourceHistory + 1,
    );
    expect(env.stats.resourceTelemetryHistory.lastWindowMs).toBe(5 * 60_000);
    expect(env.stats.processResourceHistory.lastWindowMs).toBe(5 * 60_000);
  });

  it("defers telemetry and history polling when mounted in a hidden document until visible", async () => {
    let visibilityState: DocumentVisibilityState = "hidden";
    using _visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibilityState);
    using env = stubDiagnosticsAtoms();

    await using _screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <DiagnosticsTelemetryHarness windowMs={15 * 60_000} />
      </RegistryContext.Provider>,
      { router: false },
    );

    expect(env.stats.resourceTelemetry.mounts).toBe(0);
    expect(env.stats.resourceTelemetryHistory.mounts).toBe(0);
    expect(env.stats.processResourceHistory.mounts).toBe(0);

    visibilityState = "visible";
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);
    expect(env.stats.processResourceHistory.active).toBe(1);
    expect(env.stats.resourceTelemetry.mounts).toBe(1);
    expect(env.stats.resourceTelemetryHistory.mounts).toBe(1);
    expect(env.stats.processResourceHistory.mounts).toBe(1);
  });
});
