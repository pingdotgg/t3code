import {
  DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  type SidebarProjectSection,
  type SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createSidebarProjectSectionsOptimisticController } from "./useSidebarProjectSections";

function section(
  overrides: Partial<SidebarProjectSection> & Pick<SidebarProjectSection, "id" | "name">,
): SidebarProjectSection {
  return {
    parentId: null,
    order: 0,
    ...overrides,
  };
}

function makeHarness(
  initial: SidebarProjectSectionsConfig = DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  timeoutMs = 4_000,
) {
  const registry = AtomRegistry.make();
  const serverSettingsAtom = Atom.make<{
    sidebarProjectSections?: SidebarProjectSectionsConfig;
    unrelatedCounter: number;
  }>({
    sidebarProjectSections: initial,
    unrelatedCounter: 0,
  });
  const derivedSectionsAtom = Atom.make(
    (get): SidebarProjectSectionsConfig =>
      get(serverSettingsAtom).sidebarProjectSections ?? DEFAULT_SIDEBAR_PROJECT_SECTIONS,
  );

  const controller = createSidebarProjectSectionsOptimisticController({
    readServerConfig: () => registry.get(derivedSectionsAtom),
    subscribeServerConfig: (listener) => {
      let current = true;
      return registry.subscribe(
        derivedSectionsAtom,
        (value) => {
          if (current) {
            current = false;
            return;
          }
          listener(value);
        },
        { immediate: true },
      );
    },
    timeoutMs,
  });

  const pushServerSections = (next: SidebarProjectSectionsConfig) => {
    const prev = registry.get(serverSettingsAtom);
    registry.set(serverSettingsAtom, { ...prev, sidebarProjectSections: next });
  };

  const pushUnrelatedServerSetting = () => {
    const prev = registry.get(serverSettingsAtom);
    registry.set(serverSettingsAtom, { ...prev, unrelatedCounter: prev.unrelatedCounter + 1 });
  };

  const currentConfig = () => controller.resolveConfig(registry.get(derivedSectionsAtom));

  return {
    controller,
    pushServerSections,
    pushUnrelatedServerSetting,
    currentConfig,
  };
}

describe("createSidebarProjectSectionsOptimisticController", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("clears optimistic state once stream echoes save so a later remote delete never resurrects it", () => {
    const s0 = DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    const configA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha", order: 0 })],
      projectSectionByKey: { "local:/repo": "sec-a" },
    };
    const harness = makeHarness(s0);

    const { seq } = harness.controller.beginSave(configA);
    expect(harness.currentConfig()).toEqual(configA);

    // Save ack arrives before stream echo: still keeps A visible while waiting for echo.
    harness.controller.markSaved(seq);
    expect(harness.currentConfig()).toEqual(configA);
    expect(harness.controller.store.getState().pendingConfig).toEqual(configA);

    // Unrelated ServerSettings updates must not drop pending state before the echo arrives.
    harness.pushUnrelatedServerSetting();
    expect(harness.currentConfig()).toEqual(configA);

    // Stream delivers A -> optimistic state must be cleared immediately.
    harness.pushServerSections(configA);
    expect(harness.controller.store.getState().pendingConfig).toBeNull();
    expect(harness.controller.store.getState().baseServerConfig).toBeNull();
    expect(harness.currentConfig()).toEqual(configA);

    // Remote client deletes the section and pushes S0 -> must stay S0, never resurrect A.
    harness.pushServerSections(s0);
    expect(harness.controller.store.getState().pendingConfig).toBeNull();
    expect(harness.currentConfig()).toEqual(s0);

    harness.controller.dispose();
  });

  it("converges when server normalizes A to A' either before or after onSaved", () => {
    const s0 = DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    const configA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha", order: 0 })],
      projectSectionByKey: {},
    };
    const normalizedA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha (normalized)", order: 0 })],
      projectSectionByKey: {},
    };

    // Case 1: normalized A' arrives BEFORE onSaved.
    const beforeAck = makeHarness(s0);
    const saveBefore = beforeAck.controller.beginSave(configA);
    beforeAck.pushServerSections(normalizedA);
    // While in flight, optimistic A stays shown until save finishes.
    expect(beforeAck.currentConfig()).toEqual(configA);
    beforeAck.controller.markSaved(saveBefore.seq);
    expect(beforeAck.controller.store.getState().pendingConfig).toBeNull();
    expect(beforeAck.currentConfig()).toEqual(normalizedA);
    beforeAck.controller.dispose();

    // Case 2: normalized A' arrives AFTER onSaved.
    const afterAck = makeHarness(s0);
    const saveAfter = afterAck.controller.beginSave(configA);
    afterAck.controller.markSaved(saveAfter.seq);
    expect(afterAck.currentConfig()).toEqual(configA);
    afterAck.pushServerSections(normalizedA);
    expect(afterAck.controller.store.getState().pendingConfig).toBeNull();
    expect(afterAck.currentConfig()).toEqual(normalizedA);
    afterAck.controller.dispose();
  });

  it("does not flash back to S0 or A across rapid consecutive saves A -> B", () => {
    const s0 = DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    const configA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha", order: 0 })],
      projectSectionByKey: {},
    };
    const configB: SidebarProjectSectionsConfig = {
      sections: [
        section({ id: "sec-a", name: "Alpha", order: 0 }),
        section({ id: "sec-b", name: "Beta", order: 1 }),
      ],
      projectSectionByKey: {},
    };

    // Interleaving 1: stream A arrives between save 1 ack and save 2 ack.
    const harness1 = makeHarness(s0);
    const save1 = harness1.controller.beginSave(configA);
    const save2 = harness1.controller.beginSave(configB);
    expect(harness1.currentConfig()).toEqual(configB);

    harness1.controller.markSaved(save1.seq);
    harness1.pushServerSections(configA);
    expect(harness1.currentConfig()).toEqual(configB);

    harness1.controller.markSaved(save2.seq);
    // Stream still holds superseded A -> must keep showing B without flashing A.
    expect(harness1.currentConfig()).toEqual(configB);

    harness1.pushServerSections(configB);
    expect(harness1.controller.store.getState().pendingConfig).toBeNull();
    expect(harness1.currentConfig()).toEqual(configB);
    harness1.controller.dispose();

    // Interleaving 2: both acks arrive before delayed stream A and stream B.
    const harness2 = makeHarness(s0);
    const rapid1 = harness2.controller.beginSave(configA);
    const rapid2 = harness2.controller.beginSave(configB);
    harness2.controller.markSaved(rapid1.seq);
    harness2.controller.markSaved(rapid2.seq);
    expect(harness2.currentConfig()).toEqual(configB);

    // Delayed echo of A must not flash back to A.
    harness2.pushServerSections(configA);
    expect(harness2.currentConfig()).toEqual(configB);

    // Stream delivers B -> settles cleanly.
    harness2.pushServerSections(configB);
    expect(harness2.controller.store.getState().pendingConfig).toBeNull();
    expect(harness2.currentConfig()).toEqual(configB);
    harness2.controller.dispose();
  });

  it("rolls back to server state when the latest write fails without letting stale failures clobber newer saves", () => {
    const s0 = DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    const configA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha", order: 0 })],
      projectSectionByKey: {},
    };
    const configB: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-b", name: "Beta", order: 0 })],
      projectSectionByKey: {},
    };

    // Single write fails -> immediate rollback to S0.
    const single = makeHarness(s0);
    const onlySave = single.controller.beginSave(configA);
    expect(single.currentConfig()).toEqual(configA);
    single.controller.markFailed(onlySave.seq);
    expect(single.controller.store.getState().pendingConfig).toBeNull();
    expect(single.currentConfig()).toEqual(s0);
    single.controller.dispose();

    // Older write fails while newer write is still in flight -> newer write stays active.
    const rapid = makeHarness(s0);
    const first = rapid.controller.beginSave(configA);
    const second = rapid.controller.beginSave(configB);
    rapid.controller.markFailed(first.seq);
    expect(rapid.currentConfig()).toEqual(configB);
    rapid.controller.markFailed(second.seq);
    expect(rapid.controller.store.getState().pendingConfig).toBeNull();
    expect(rapid.currentConfig()).toEqual(s0);
    rapid.controller.dispose();
  });

  it("clears optimistic state after the fallback timeout if no stream echo arrives", () => {
    vi.useFakeTimers();
    const s0 = DEFAULT_SIDEBAR_PROJECT_SECTIONS;
    const configA: SidebarProjectSectionsConfig = {
      sections: [section({ id: "sec-a", name: "Alpha", order: 0 })],
      projectSectionByKey: {},
    };
    const harness = makeHarness(s0, 4_000);

    const { seq } = harness.controller.beginSave(configA);
    harness.controller.markSaved(seq);
    expect(harness.currentConfig()).toEqual(configA);

    vi.advanceTimersByTime(3_999);
    expect(harness.currentConfig()).toEqual(configA);

    vi.advanceTimersByTime(1);
    expect(harness.controller.store.getState().pendingConfig).toBeNull();
    expect(harness.currentConfig()).toEqual(s0);

    harness.controller.dispose();
  });
});
