import { RegistryContext } from "@effect/atom-react";
import { AuthDiagnosticsReadScope, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ResourceTelemetryDiagnostics } from "../components/settings/ResourceTelemetryDiagnostics";
import { serverEnvironment } from "../state/server";
import { environmentSession } from "../state/session";

const environmentId = EnvironmentId.make("local");

interface TrackedAtomStats {
  active: number;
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
  const resourceTelemetry: TrackedAtomStats = { active: 0, lastWindowMs: null };
  const resourceTelemetryHistory: TrackedAtomStats = { active: 0, lastWindowMs: null };

  const spies = [
    vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(sessionAtom as never),
    vi
      .spyOn(serverEnvironment, "resourceTelemetry")
      .mockImplementation(makeTrackedAtomFamily(resourceTelemetry) as never),
    vi
      .spyOn(serverEnvironment, "resourceTelemetryHistory")
      .mockImplementation(makeTrackedAtomFamily(resourceTelemetryHistory) as never),
  ];

  return {
    registry,
    stats: { resourceTelemetry, resourceTelemetryHistory },
    [Symbol.dispose]() {
      for (const spy of spies) spy.mockRestore();
      registry.dispose();
    },
  };
}

describe("diagnostics telemetry visibility", () => {
  it("drops live telemetry and history polling while the document is hidden", async () => {
    let visibilityState: DocumentVisibilityState = "visible";
    using _visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibilityState);
    using env = stubDiagnosticsAtoms();

    await using _screen = await render(
      <RegistryContext.Provider value={env.registry}>
        <ResourceTelemetryDiagnostics environmentId={environmentId} />
      </RegistryContext.Provider>,
      { router: false },
    );
    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);

    await page.getByRole("button", { name: "5m" }).click();

    visibilityState = "hidden";
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(env.stats.resourceTelemetry.active).toBe(0);
    expect(env.stats.resourceTelemetryHistory.active).toBe(0);

    visibilityState = "visible";
    await act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(env.stats.resourceTelemetry.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.active).toBe(1);
    expect(env.stats.resourceTelemetryHistory.lastWindowMs).toBe(5 * 60_000);
  });
});
