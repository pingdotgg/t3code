import { expect, it } from "vite-plus/test";

import { createUnsentLineCommentStore } from "./unsentLineComments.ts";

it("drops the scope written longest ago once the limit is passed", () => {
  const store = createUnsentLineCommentStore<string>(2);
  store.set("a", "first");
  store.set("b", "second");
  store.set("a", "first, edited");
  store.set("c", "third");

  expect(store.get("a")).toBe("first, edited");
  expect(store.get("b")).toBeUndefined();
  expect(store.get("c")).toBe("third");
});
