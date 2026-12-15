import { assert, it } from "@effect/vitest";

import { hostSettingsFields, sourceControlDefinition } from "./AgentsSourceControlLogic.ts";

it("Bitbucket's API token field links where to create one with the scopes it needs, as apps/web", () => {
  const field = hostSettingsFields(sourceControlDefinition("bitbucket")).find(
    (candidate) => candidate.descriptionLink !== null,
  );
  assert.strictEqual(field?.descriptionLink?.label, "Create an API token");
  const href = new URL(field?.descriptionLink?.href ?? "about:blank");
  assert.strictEqual(href.host, "id.atlassian.com");
  assert.include(href.searchParams.get("selectedScopes") ?? "", "write:pullrequest:bitbucket");
});
