import { assert, describe, it } from "@effect/vitest";
import { SourceControlProviderKind, type SourceControlDiscoveryResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HtmlCommand } from "effect/ui/html";
import { Story } from "effect/ui/testing";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import {
  PublishMessage,
  PublishRepository,
  PublishRepositoryDialog,
} from "./PublishRepositoryDialog.ts";

const discovery: SourceControlDiscoveryResult = {
  versionControlSystems: [],
  sourceControlProviders: [
    {
      kind: SourceControlProviderKind.make("github"),
      label: "GitHub",
      status: "available",
      version: Option.none(),
      installHint: "Install gh",
      detail: Option.none(),
      auth: {
        status: "authenticated",
        account: Option.some("octo"),
        host: Option.some("github.com"),
        detail: Option.none(),
      },
    },
  ],
};

describe("PublishRepositoryDialog", () => {
  it.effect("prefills the signed-in account and publishes to the named repository", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(PublishRepositoryDialog, {
        environmentId: memoryEnvironmentId,
        cwd: "/repo",
        offered: null,
        canPublish: true,
      });
      s.loaded("discovery", discovery);

      // Next moves to the repository step and puts the cursor in its field.
      s.send(PublishMessage.PressedNext())
        .expectExact(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true });
      assert.strictEqual(s.model.step, 1);
      assert.strictEqual(s.model.repository, null);

      s.send(PublishMessage.UpdatedRepository({ value: "octo/app" }))
        .send(PublishMessage.PressedPublish())
        .expectHas(
          PublishRepository.make({
            cwd: "/repo",
            provider: SourceControlProviderKind.make("github"),
            repository: "octo/app",
            visibility: "private",
            remoteName: "origin",
            protocol: "ssh",
          }),
        );
      assert.isTrue(s.model.pending);
      s.resolve(PublishRepository, PublishMessage.FailedPublish({ message: "name taken" }));
      assert.strictEqual(s.model.error, "name taken");
      assert.strictEqual(s.model.step, 1);
    }),
  );
});
