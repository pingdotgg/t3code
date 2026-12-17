import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  addThreadToPopoutWindow,
  closeThreadPopout,
  popoutsInWindow,
  type ThreadPopout,
  useThreadPopoutStore,
} from "./threadPopoutStore";

const ref = (threadId: string) => ({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make(threadId),
});

function seedWindow(name: string) {
  const close = vi.fn();
  const stopMirroringStyles = vi.fn();
  const threadRef = ref("a");
  const key = "env:a";
  const popout = {
    key,
    name,
    threadRef,
    window: { closed: false, close, document: { hasFocus: () => false } },
    stopMirroringStyles,
  } as unknown as ThreadPopout;
  useThreadPopoutStore.setState({
    popouts: [popout],
    citations: {},
    workingKey: null,
    layouts: {
      [name]: {
        columns: [
          {
            id: `${key}:column`,
            size: 1,
            panes: [{ id: key, target: { kind: "server", threadRef }, size: 1 }],
          },
        ],
        activePaneId: key,
      },
    },
  });
  return { close, stopMirroringStyles };
}

describe("pop-out windows with several threads", () => {
  beforeEach(() => {
    useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null, layouts: {} });
  });

  it("adds a thread as a new pane of the same window", () => {
    seedWindow("w");
    expect(addThreadToPopoutWindow("w", ref("b"))).toBe(true);
    expect(popoutsInWindow("w")).toHaveLength(2);
    const layout = useThreadPopoutStore.getState().layouts.w!;
    expect(layout.columns).toHaveLength(2);
    expect(layout.activePaneId).toBe(popoutsInWindow("w")[1]!.key);
  });

  it("keeps the window open until its last thread leaves", () => {
    const { close, stopMirroringStyles } = seedWindow("w");
    addThreadToPopoutWindow("w", ref("b"));

    closeThreadPopout(ref("a"));
    expect(close).not.toHaveBeenCalled();
    expect(popoutsInWindow("w").map((popout) => popout.threadRef.threadId)).toEqual(["b"]);
    expect(useThreadPopoutStore.getState().layouts.w!.columns).toHaveLength(1);

    closeThreadPopout(ref("b"));
    expect(close).toHaveBeenCalledOnce();
    expect(stopMirroringStyles).toHaveBeenCalledOnce();
    expect(useThreadPopoutStore.getState().layouts).toEqual({});
  });

  it("refuses a window that is gone", () => {
    expect(addThreadToPopoutWindow("missing", ref("b"))).toBe(false);
  });
});
