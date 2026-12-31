import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  clearOpenMarkdownEditsEnvironment,
  openMarkdownEdit,
  openMarkdownEditAtom,
  typeMarkdownEdit,
} from "./openMarkdownEdits.ts";

it("drops the unsaved edits of a removed environment and keeps the others", () => {
  const registry = AtomRegistry.make();
  const scope = (environment: string) => ({
    environmentId: EnvironmentId.make(environment),
    panelRef: { environmentId: EnvironmentId.make("local"), threadId: ThreadId.make("thread") },
    url: "https://github.com/owner/repo/pull/1",
    field: "description",
  });
  for (const environment of ["remote", "remote-2"]) {
    typeMarkdownEdit(openMarkdownEdit(registry, scope(environment), "Saved"), "Unsaved");
  }

  clearOpenMarkdownEditsEnvironment(registry, EnvironmentId.make("remote"));

  expect(registry.get(openMarkdownEditAtom(scope("remote")))).toBeNull();
  expect(registry.get(openMarkdownEditAtom(scope("remote-2")))?.text).toBe("Unsaved");
});
