import { expect, it } from "vite-plus/test";
import { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveIssueAutoFixRule } from "@t3tools/contracts/issueAutoFix";
import * as Layer from "effect/Layer";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentRegistry } from "./connection/registry.ts";
import { createIssueAutoFixEnvironmentAtoms, issueAutoFixRuleSummary } from "./issueAutoFix.ts";

it("guards all three read commands and every mutation before sending to an environment", () => {
  const commands = createIssueAutoFixEnvironmentAtoms(
    Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<EnvironmentRegistry, never>,
  );
  const registry = AtomRegistry.make();
  for (const [key, command] of Object.entries(commands)) {
    expect(command.requiredScopes()).toEqual([
      ["listRules", "testMatch", "listRuns"].includes(key)
        ? AuthOrchestrationReadScope
        : AuthOrchestrationOperateScope,
    ]);
    expect(registry.get(command.permissionAtom(null))).toBe(false);
  }
  registry.dispose();
  expect(
    issueAutoFixRuleSummary(
      resolveIssueAutoFixRule(
        {
          name: "Bugs",
          projectId: ProjectId.make("app"),
          matcher: { titlePrefixes: ["[BUG]"], requiredLabels: ["ready"] },
        },
        "rule",
      ),
    ),
  ).toBe("Bugs · [BUG] · #ready · main");
});
