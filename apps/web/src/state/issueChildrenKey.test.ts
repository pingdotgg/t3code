import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { issueChildrenKey, nestedTaskKeys } from "./issueChildrenKey";

const env = "env-1" as EnvironmentId;
const project = (id: string) => id as ProjectId;
const scope = (projectId: string, name = "org/proj", host = "dev.azure.com") => ({
  projectId: project(projectId),
  host,
  scope: name,
});
const key = (parent: string, s = scope("p1"), e = env) => issueChildrenKey(e, s, parent);
const children = (...keys: string[]) => ({ tasks: keys.map((k) => ({ key: k })) });

describe("issueChildrenKey", () => {
  it("ignores host and scope case, as the list does", () => {
    expect(key("1", scope("p1", "Org/Proj", "Dev.Azure.com"))).toBe(key("1"));
  });

  it("keeps projects, environments and keys apart", () => {
    const keys = new Set([
      key("1"),
      key("2"),
      key("1", scope("p2")),
      key("1", scope("p1", "org/other")),
      key("1", scope("p1"), "env-2" as EnvironmentId),
    ]);
    expect(keys.size).toBe(5);
  });
});

describe("nestedTaskKeys", () => {
  it("nests the tasks of a story listed at the top level", () => {
    const nested = nestedTaskKeys(new Map([[key("10"), children("11", "12")]]));
    expect(nested).toEqual(new Set([key("11"), key("12")]));
  });

  it("keeps a story's own tasks in the list when the story is itself a task (feature > story > tasks)", () => {
    const nested = nestedTaskKeys(
      new Map([
        [key("1"), children("10")],
        [key("10"), children("11", "12")],
      ]),
    );
    expect(nested).toEqual(new Set([key("10")]));
  });

  it("does not nest a task whose parent is not listed", () => {
    expect(nestedTaskKeys(new Map([[key("10"), children("11")]])).has(key("99"))).toBe(false);
    expect(nestedTaskKeys(new Map())).toEqual(new Set());
  });

  it("nests per scope", () => {
    const other = scope("p1", "org/other");
    const nested = nestedTaskKeys(
      new Map([
        [key("10"), children("11")],
        [key("20", other), children("21")],
      ]),
    );
    expect(nested).toEqual(new Set([key("11"), key("21", other)]));
  });

  it("does not let the same task key in another project or scope nest", () => {
    const nested = nestedTaskKeys(new Map([[key("10"), children("11")]]));
    expect(nested.has(key("11", scope("p2")))).toBe(false);
    expect(nested.has(key("11", scope("p1", "org/other")))).toBe(false);
    expect(nested.has(key("11", scope("p1"), "env-2" as EnvironmentId))).toBe(false);
  });

  it("nests nothing for a cycle rather than hiding every row", () => {
    const nested = nestedTaskKeys(
      new Map([
        [key("1"), children("2")],
        [key("2"), children("1")],
      ]),
    );
    expect(nested).toEqual(new Set());
  });
});
