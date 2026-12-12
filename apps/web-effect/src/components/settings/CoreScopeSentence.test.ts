import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";

import { scopeEnvironmentLabels } from "./CoreScopeSentence.ts";

it("tells apart environments that share both a name and an address", () => {
  const devbox = (environmentId: string, displayUrl = "http://devbox:3773") => ({
    environmentId: EnvironmentId.make(environmentId),
    label: "devbox",
    address: "devbox:3773",
    displayUrl,
  });
  const environments = [devbox("old"), devbox("new")];
  assert.deepStrictEqual(
    environments.map((env) => scopeEnvironmentLabels(env, environments)),
    [
      { primary: "devbox", secondary: "old" },
      { primary: "devbox", secondary: "new" },
    ],
  );
  const first = devbox("a", "http://devbox:3773/a");
  const twoPaths = [first, devbox("b", "http://devbox:3773/b")];
  assert.strictEqual(scopeEnvironmentLabels(first, twoPaths).secondary, "http://devbox:3773/a");
});
