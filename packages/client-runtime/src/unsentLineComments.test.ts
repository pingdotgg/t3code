import { expect, it } from "vite-plus/test";

import {
  clearUnsentLineCommentsEnvironment,
  createUnsentLineCommentStore,
} from "./unsentLineComments.ts";

it("drops the scope written longest ago once the limit is passed", () => {
  const store = createUnsentLineCommentStore<string>(2);
  store.set("env", "a", "first");
  store.set("env", "b", "second");
  store.set("env", "a", "first, edited");
  store.set("env", "c", "third");

  expect(store.get("env", "a")).toBe("first, edited");
  expect(store.get("env", "b")).toBeUndefined();
  expect(store.get("env", "c")).toBe("third");
});

it("drops a removed environment's comments from every store and keeps the others", () => {
  const files = createUnsentLineCommentStore<string>();
  const diffs = createUnsentLineCommentStore<string>();
  files.set("removed", "a", "gone");
  diffs.set("removed", "a", "gone too");
  files.set("kept", "a", "still here");

  clearUnsentLineCommentsEnvironment("removed");

  expect(files.get("removed", "a")).toBeUndefined();
  expect(diffs.get("removed", "a")).toBeUndefined();
  expect(files.get("kept", "a")).toBe("still here");
});
