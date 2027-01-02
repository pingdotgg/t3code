import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { isCaptainRowListed } from "./captain.ts";

const environmentId = EnvironmentId.make("here");
const row = (id: string, depth: number, active = false) => ({
  depth,
  active,
  childThreadId: ThreadId.make(id),
  subagent: null,
  rawSubagent: null,
});

describe("the rows a captain's flat list has", () => {
  it("lists the captain's own threads whatever their state", () => {
    expect(isCaptainRowListed(row("own", 0), [], environmentId)).toBe(true);
  });

  it("leaves out what one of its threads ran before", () => {
    expect(isCaptainRowListed(row("old", 1), [], environmentId)).toBe(false);
  });

  it("lists a thread one of its threads is running", () => {
    expect(isCaptainRowListed(row("live", 1, true), [], environmentId)).toBe(true);
  });

  it("lists a nested thread that asks for the user", () => {
    const asking = [{ environmentId, id: ThreadId.make("asking") }];
    expect(isCaptainRowListed(row("asking", 2), asking, environmentId)).toBe(true);
    expect(isCaptainRowListed(row("other", 2), asking, environmentId)).toBe(false);
  });
});
