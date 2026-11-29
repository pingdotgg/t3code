import { expect, it } from "vite-plus/test";
import { parsePstackRoleDefinitions } from "./roles.ts";

const role = {
  label: "feature, refactoring",
  kind: "pool",
  defaults: [
    { kind: "model", model: "vendor/model-high-fast", effort: "xhigh" },
    { kind: "inherit" },
  ],
};

it("keeps model identifiers, explicit effort, inherited seats and role semantics separate", () => {
  const roles = [role, { ...role, label: "independent reviewers", kind: "panel" }];
  expect(parsePstackRoleDefinitions(JSON.stringify({ schemaVersion: 1, roles }))).toEqual(roles);
});

it.each([
  { schemaVersion: 2, roles: [role] },
  { schemaVersion: 1, roles: [] },
  { schemaVersion: 1, roles: [role, role] },
  { schemaVersion: 1, roles: [{ ...role, label: " role " }] },
  { schemaVersion: 1, roles: [{ ...role, label: "role: value" }] },
  { schemaVersion: 1, roles: [{ ...role, kind: "parallel" }] },
  { schemaVersion: 1, roles: [{ ...role, defaults: [] }] },
  { schemaVersion: 1, roles: [{ ...role, defaults: [{ kind: "model", model: "" }] }] },
  {
    schemaVersion: 1,
    roles: [{ ...role, defaults: [{ kind: "model", model: "vendor/model", effort: "ultra" }] }],
  },
  {
    schemaVersion: 1,
    roles: [{ ...role, defaults: [{ kind: "model", model: "vendor/model", effrot: "high" }] }],
  },
])("rejects invalid role manifests: %j", (manifest) => {
  expect(() => parsePstackRoleDefinitions(JSON.stringify(manifest))).toThrow();
});
