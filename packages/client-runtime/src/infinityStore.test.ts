// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { expect, it } from "vite-plus/test";
import {
  activeInfinityDesktop,
  addInfinityThreadPane,
  deleteInfinityDesktop,
  infinityEdgeIndicators,
  infinityMetrics,
  loadInfinityLayout,
  moveInfinityPane,
  removeInfinityPane,
  saveDesktopName,
  screenToInfinityWorld,
  selectInfinityLivePaneIds,
  zoomInfinityCameraAt,
} from "./infinityStore.ts";

it("persists desktop isolation and scopes equal thread ids to their host", () => {
  let state = loadInfinityLayout(null, "Canvas");
  for (const key of ["local:t", "remote:t", "local:t"])
    state = addInfinityThreadPane(state, "1", key).state;
  state = moveInfinityPane(state, "1", "local:t", { col: 1, row: 0 });
  const first = activeInfinityDesktop(state);
  expect(first.panes).toHaveLength(2);
  expect(first.panes[0]).not.toMatchObject({ col: 1, row: 0 });
  state = saveDesktopName(state, "Review", false);
  state = addInfinityThreadPane(state, state.activeDesktopId, "remote:t").state;
  state = loadInfinityLayout(JSON.stringify(state), "Canvas");
  expect(activeInfinityDesktop(state).name).toBe("Review");
  state = removeInfinityPane(state, state.activeDesktopId, "remote:t");
  expect(activeInfinityDesktop(state).panes).toEqual([]);
  state = deleteInfinityDesktop(state, state.activeDesktopId);
  expect(activeInfinityDesktop(state)).toEqual(first);
  expect(deleteInfinityDesktop(state, "1")).toEqual(state);
});
it("keeps the pointer anchored at both zoom limits", () => {
  const camera = { x: -300, y: 70, zoom: 1 };
  for (const [target, limit] of [
    [0, 0.1],
    [3, 2],
  ] as const) {
    const next = zoomInfinityCameraAt(camera, 120, 200, target);
    expect(next.zoom).toBe(limit);
    expect(screenToInfinityWorld(next, 120, 200)).toEqual(screenToInfinityWorld(camera, 120, 200));
  }
});
it("leases only four visible panes, prioritizes focus and groups waiting panes off screen", () => {
  const panes = Array.from({ length: 8 }, (_, col) => ({ col, row: 0, id: String(col) }));
  const metrics = infinityMetrics(1375, 480);
  const camera = { x: 0, y: 0, zoom: 0.5 };
  const live = selectInfinityLivePaneIds({ panes, focusedPaneId: "5", metrics, camera });
  expect(live.size).toBe(4);
  expect(live.has("5")).toBe(true);
  expect(live.has("6")).toBe(false);
  const edges = infinityEdgeIndicators({
    panes,
    camera,
    metrics,
    area: metrics.fit,
    mergeDistance: 44,
  });
  expect(edges.map((edge) => edge.paneIds)).toEqual([["6", "7"]]);
});
