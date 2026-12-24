import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "vite-plus/test";

import {
  closeSplit,
  splitCapacity,
  splitLayout,
  splitWith,
  useThreadSplit,
} from "./threadSplitStore";

it("keeps one editor per scoped thread through promotion, shrinking and restoring panes", () => {
  const local = EnvironmentId.make("local");
  const main = scopeThreadRef(local, ThreadId.make("a"));
  const remote = scopeThreadRef(EnvironmentId.make("remote"), main.threadId);
  const third = scopeThreadRef(local, ThreadId.make("b"));
  const other = scopeThreadRef(local, ThreadId.make("c"));
  useThreadSplit.setState({ capacity: splitCapacity(1400), threads: [] });
  splitWith(main, { ...main });
  splitWith(main, remote);
  splitWith(main, { ...remote });
  splitWith(main, third);
  splitWith(main, other);
  expect(splitLayout(useThreadSplit.getState(), main).visible).toEqual([remote, third]);
  expect(splitLayout(useThreadSplit.getState(), other).peers).toEqual([]);

  useThreadSplit.setState({ capacity: splitCapacity(700) });
  splitWith(remote, other);
  expect(splitLayout(useThreadSplit.getState(), remote)).toEqual({
    canAdd: false,
    peers: [main, third],
    visible: [],
  });
  useThreadSplit.setState({ capacity: splitCapacity(1000) });
  expect(splitLayout(useThreadSplit.getState(), remote).visible).toEqual([main]);
  closeSplit(main);
  expect(splitLayout(useThreadSplit.getState(), remote).visible).toEqual([third]);
  closeSplit(third);
  expect(useThreadSplit.getState().threads).toEqual([]);
});
