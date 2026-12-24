import { useAtomValue } from "@effect/atom-react";
import {
  createDiagnosticsReadingsAtom,
  type DiagnosticsReading,
} from "@t3tools/client-runtime/server-diagnostics";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { appAtomRegistry } from "./atom-registry";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";
import { environmentSession } from "./session";

function createReadings<A>(
  label: string,
  query: (environmentId: EnvironmentId) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
) {
  const readingsAtom = createDiagnosticsReadingsAtom({
    label: `mobile:diagnostics:${label}`,
    presentationsAtom: environmentPresentations.presentationsAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    query,
  });
  return function useReadings(environmentIds: ReadonlyArray<EnvironmentId>): {
    readonly readings: ReadonlyArray<DiagnosticsReading<A>>;
    /** Whether a read the user asked for is still running. */
    readonly refreshing: boolean;
    readonly refresh: () => void;
  } {
    const readings = useAtomValue(readingsAtom(environmentIds));
    const [asked, setAsked] = useState(false);
    const pending = readings.some(({ isPending }) => isPending);
    if (asked && !pending) setAsked(false);
    return {
      readings,
      refreshing: asked && pending,
      refresh: () => {
        for (const { environmentId, denied } of readings) {
          if (denied === null) appAtomRegistry.refresh(query(environmentId));
        }
        setAsked(true);
      },
    };
  };
}

/** What each environment's server started, read when asked and not kept up to date. */
export const useProcessReadings = createReadings("processes", (environmentId) =>
  serverEnvironment.processDiagnostics({ environmentId, input: {} }),
);

export const useTraceReadings = createReadings("traces", (environmentId) =>
  serverEnvironment.traceDiagnostics({ environmentId, input: {} }),
);

export const useResourceReadings = createReadings("resources", (environmentId) =>
  serverEnvironment.resourceTelemetrySnapshot({ environmentId, input: {} }),
);
