import { describe, expect, it } from "vite-plus/test";

import { appendPendingKeys } from "./pendingKeys";

const pasted = (name: string) => ({ name, value: `${name}-value`, text: `${name}=${name}-value` });

describe("appendPendingKeys", () => {
  it("gives each pasted key its own save request id and keeps it when the key moves", () => {
    const keys = appendPendingKeys([], [pasted("A"), pasted("B")]);
    expect(keys[0]!.requestId).not.toBe(keys[1]!.requestId);

    const moved = appendPendingKeys(appendPendingKeys([], [pasted("C")]), keys);
    expect(moved.map((key) => [key.name, key.requestId])).toEqual([
      ["C", moved[0]!.requestId],
      ["A", keys[0]!.requestId],
      ["B", keys[1]!.requestId],
    ]);
  });
});
