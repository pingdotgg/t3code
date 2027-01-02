import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { createDisconnectedVoiceLabelAtom } from "./destination.ts";

it("stays disconnected through the retries that wait for an updating server", () => {
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const phase = Atom.make<EnvironmentPresentation["connection"]["phase"]>("connecting");
  const environmentId = EnvironmentId.make("host");
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "host",
    httpBaseUrl: "http://host.test",
    wsBaseUrl: "ws://host.test",
  });
  const presentation = Atom.make(
    (get) =>
      ({
        entry: { target },
        connection: { phase: get(phase), error: null, traceId: null },
      }) as EnvironmentPresentation,
  );
  const label = createDisconnectedVoiceLabelAtom(() => presentation)(environmentId);
  let unmount = registry.mount(label);
  const labels = [registry.get(label)];
  for (const next of ["connected", "reconnecting", "connecting", "connected"] as const) {
    registry.set(phase, next);
    if (next === "connecting") {
      // Opening another thread mid-retry unmounts the composer for a moment.
      unmount();
      scheduled.splice(0).forEach((task) => task());
      unmount = registry.mount(label);
    }
    labels.push(registry.get(label));
  }
  // Only the first attempt is not yet "disconnected".
  expect(labels).toEqual([null, null, "host", "host", null]);
});
