import { assert, describe, it } from "@effect/vitest";
import {
  SourceControlProviderKind,
  type SourceControlDiscoveryResult,
} from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as Story from "effect/ui/testing/Story";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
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
        environmentId: LOCAL_ENVIRONMENT_ID,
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

  it.effect("asks the checkout for a GitLab host and publishes to it, as apps/web", () =>
    Effect.gen(function* () {
      const gitlab = SourceControlProviderKind.make("gitlab");
      const s = yield* Story.make(PublishRepositoryDialog, {
        environmentId: LOCAL_ENVIRONMENT_ID,
        cwd: "/repo",
        offered: { gitlab: true },
        canPublish: true,
      });
      s.loaded("discovery", {
        versionControlSystems: [],
        sourceControlProviders: [
          {
            kind: gitlab,
            label: "GitLab",
            status: "available",
            version: Option.none(),
            installHint: "Install glab",
            detail: Option.none(),
            auth: {
              status: "authenticated",
              account: Option.some("octo"),
              host: Option.none(),
              detail: Option.none(),
            },
          },
        ],
      });
      assert.deepStrictEqual(s.queryInfo.find((info) => info.name === "publishHost")?.args, {
        environmentId: LOCAL_ENVIRONMENT_ID,
        cwd: "/repo",
        provider: gitlab,
      });
      s.keepPending("publishHost");
      s.send(PublishMessage.PressedNext()).resolve(HtmlCommand.Focus, { found: true });
      s.send(PublishMessage.UpdatedRepository({ value: "octo/app" }));
      // Publishing waits for the checkout's host.
      s.send(PublishMessage.PressedPublish()).expectNone();
      s.loaded("publishHost", { host: "gitlab.example.com" });
      s.send(PublishMessage.PressedPublish()).expectHas(
        PublishRepository.make({
          cwd: "/repo",
          provider: gitlab,
          repository: "octo/app",
          visibility: "private",
          expectedHost: "gitlab.example.com",
          remoteName: "origin",
          protocol: "ssh",
        }),
      );
      s.resolve(PublishRepository, PublishMessage.FailedPublish({ message: "name taken" }));
    }),
  );
});
