import { EnvironmentId, type HostPressure, ThreadId } from "@t3tools/contracts";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { hostPressureExplanation } from "@t3tools/client-runtime/host-pressure-dismissals";

import { formatBytes } from "../settings/DataFormat.ts";
import { StoredHostPressureDismissals, threadHostPressureNote } from "./hostPressure.ts";
import { SidebarClock } from "./sidebarClock.ts";
import {
  hostPressureMovableThreads,
  SidebarHostPressureWarning,
} from "./SidebarHostPressureWarning.ts";

const NOW = "2026-12-02T10:00:00.000Z";
const SINCE = Date.parse("2026-12-02T09:30:00.000Z");
const environmentId = EnvironmentId.make("env-strained");
const heavyThread = ThreadId.make("thread-heavy");

const pressure = (overrides: Partial<HostPressure> = {}): HostPressure => ({
  memory: "severe",
  cpu: "none",
  io: "none",
  disk: "none",
  diskFreeBytes: null,
  heaviestAgents: [
    { threadId: heavyThread, agent: "codex", memoryBytes: 6 * 1024 ** 3, cpuCores: 2 },
    { threadId: null, agent: "claude", memoryBytes: 2 * 1024 ** 3, cpuCores: null },
  ],
  severeSince: { memory: SINCE },
  ...overrides,
});

const props = (value: HostPressure) => ({
  entries: [
    {
      environmentId,
      label: "Build box",
      pressure: value,
      canForceStop: true,
      reportsMoveBlockers: false,
    },
  ],
  threadTitles: { [`${environmentId}:${heavyThread}`]: "Port the sidebar" },
});

const pill = HtmlLocator.role("button", { name: "Build box is low on memory" });

describe("SidebarHostPressureWarning", () => {
  it.effect("warns about a strained machine and hides once dismissed until it clears", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SidebarHostPressureWarning, props(pressure()));
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, NOW)
        .shared(StoredHostPressureDismissals, [])
        .expect(pill)
        .toExist();

      const hidden = yield* HtmlScene.make(SidebarHostPressureWarning, props(pressure()));
      hidden
        .shared(I18n, { locale: "en" })
        .shared(SidebarClock, NOW)
        .shared(StoredHostPressureDismissals, [
          { environmentId, kind: "memory", since: SINCE, until: null },
        ])
        .expect(pill)
        .toBeAbsent();

      // A new episode of the same problem shows the warning again.
      const again = yield* HtmlScene.make(
        SidebarHostPressureWarning,
        props(pressure({ severeSince: { memory: SINCE + 60_000 } })),
      );
      again
        .shared(I18n, { locale: "en" })
        .shared(SidebarClock, NOW)
        .shared(StoredHostPressureDismissals, [
          { environmentId, kind: "memory", since: SINCE, until: null },
        ])
        .expect(pill)
        .toExist();
    }),
  );

  it.effect("says nothing while the machine is only busy", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(
        SidebarHostPressureWarning,
        props(pressure({ memory: "elevated", severeSince: {} })),
      );
      s.shared(I18n, { locale: "en" })
        .shared(SidebarClock, NOW)
        .shared(StoredHostPressureDismissals, [])
        .expect(HtmlLocator.role("button"))
        .toBeAbsent();
    }),
  );

  it("notes only the heaviest agents' threads on a connected, strained machine", () => {
    const m = messagesFor("en");
    assert.strictEqual(
      threadHostPressureNote(pressure(), heavyThread, true, m),
      "Using 6.00 GB while this machine is low on memory. Stopping it helps the rest.",
    );
    assert.strictEqual(
      threadHostPressureNote(pressure({ memory: "none", cpu: "severe" }), heavyThread, true, m),
      "Using 2 cores while this machine is overloaded. Stopping it helps the rest.",
    );
    assert.isNull(threadHostPressureNote(pressure(), heavyThread, false, m));
    assert.isNull(threadHostPressureNote(pressure(), ThreadId.make("thread-light"), true, m));
    assert.isNull(threadHostPressureNote(pressure({ memory: "elevated" }), heavyThread, true, m));
    assert.isNull(threadHostPressureNote(undefined, heavyThread, true, m));
  });

  // apps/web offers Move only where links allow moves, for a thread the host would let go now,
  // and only when the host reports what blocks a move.
  it("offers Move only for a heavy thread the host would let go now", () => {
    const entry = (reportsMoveBlockers: boolean) => ({
      environmentId,
      label: "Build box",
      pressure: pressure(),
      canForceStop: true,
      reportsMoveBlockers,
    });
    const heavy = { environmentId, threadId: heavyThread };
    const light = { environmentId, threadId: ThreadId.make("thread-light") };
    const threads = [
      { ref: heavy, canMoveNow: true },
      { ref: light, canMoveNow: true },
    ];
    assert.deepStrictEqual(hostPressureMovableThreads([entry(true)], threads, [environmentId]), [
      threadKey(heavy),
    ]);
    assert.deepStrictEqual(
      hostPressureMovableThreads([entry(false)], threads, [environmentId]),
      [],
    );
    assert.deepStrictEqual(hostPressureMovableThreads([entry(true)], threads, []), []);
    assert.deepStrictEqual(
      hostPressureMovableThreads([entry(true)], [{ ref: heavy }], [environmentId]),
      [],
    );
  });

  it("explains a macOS memory warning by the local agents' memory, as apps/web", () => {
    const m = messagesFor("en");
    assert.strictEqual(
      m(
        hostPressureExplanation(
          "memory",
          pressure({ macOSMemory: { since: 1, agentBytes: 3 * 1024 ** 3 } }),
          formatBytes,
        ),
      ),
      "Local agents and their tools use about 3.00 GB. macOS can include this in T3 Code’s memory total.",
    );
    assert.strictEqual(
      m(
        hostPressureExplanation(
          "memory",
          pressure({ macOSMemory: { since: 1, agentBytes: null } }),
          formatBytes,
        ),
      ),
      "macOS can include local agents and their tools in T3 Code’s memory total.",
    );
  });
});
