import type { IssueChildren } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { doneCount } from "./IssueChildTasks";

const task = (key: string, category: "open" | "closed") =>
  ({
    key,
    displayKey: `#${key}`,
    title: key,
    url: `https://example.test/${key}`,
    state: { category, name: category },
    assignees: [],
  }) as unknown as IssueChildren["tasks"][number];

describe("doneCount", () => {
  it("counts closed tasks over readable tasks, ignoring hidden ones", () => {
    const children = {
      parentKey: "1",
      tasks: [task("a", "closed"), task("b", "open"), task("c", "closed"), task("d", "open")],
      hiddenCount: 5,
    } as IssueChildren;
    expect(doneCount(children)).toEqual({ done: 2, total: 4 });
  });

  it("is 0/0 for no tasks", () => {
    expect(doneCount({ parentKey: "1", tasks: [], hiddenCount: 0 })).toEqual({ done: 0, total: 0 });
  });
});
