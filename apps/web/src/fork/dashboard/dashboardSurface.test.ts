import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { useClosedViewStore } from "../../closedViewStore";
import { useRightPanelStore } from "../../rightPanelStore";

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

describe("retired Dashboard persistence cleanup", () => {
  it("drops persisted dashboard surfaces on same-version rightPanelStore rehydration", () => {
    const merge = useRightPanelStore.persist.getOptions().merge!;
    const initial = useRightPanelStore.getInitialState();
    const merged = merge(
      {
        byThreadKey: {
          "env-1::thread-1": {
            isOpen: true,
            activeSurfaceId: "dashboard",
            surfaces: [
              { id: "dashboard", kind: "dashboard" },
              { id: "replies", kind: "replies" },
              { id: "files", kind: "files" },
            ],
            split: { leftActiveId: "dashboard", rightActiveId: "files", focused: "left" },
          },
          "env-1::thread-2": {
            isOpen: true,
            activeSurfaceId: "replies",
            surfaces: [
              { id: "dashboard", kind: "dashboard" },
              { id: "replies", kind: "replies" },
            ],
          },
        },
        threadPanelVisibilityByThreadKey: {},
      },
      initial,
    );

    expect(merged.byThreadKey["env-1::thread-1"]).toMatchObject({
      isOpen: true,
      activeSurfaceId: "files",
      surfaces: [{ id: "files", kind: "files" }],
    });
    expect(merged.byThreadKey["env-1::thread-1"]?.split).toBeUndefined();
    expect(merged.byThreadKey["env-1::thread-2"]).toMatchObject({
      isOpen: false,
      activeSurfaceId: null,
      surfaces: [],
    });
  });

  it("drops persisted closed dashboard tab entries on same-version closedViewStore rehydration", () => {
    const merge = useClosedViewStore.persist.getOptions().merge!;
    const initial = useClosedViewStore.getInitialState();
    const merged = merge(
      {
        entries: [
          {
            id: "closed-dashboard",
            kind: "panel-tab",
            threadRef,
            surface: { id: "dashboard", kind: "dashboard" },
          },
          {
            id: "closed-files",
            kind: "panel-tab",
            threadRef,
            surface: { id: "files", kind: "files" },
          },
        ],
      },
      initial,
    );

    expect(merged.entries.map((entry) => entry.id)).toEqual(["closed-files"]);
  });
});
