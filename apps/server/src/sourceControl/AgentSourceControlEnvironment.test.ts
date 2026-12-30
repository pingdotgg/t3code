import { assert, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";

const github = SourceControlProviderKind.make("github");

// regression: #69097 a repository read that Git did not answer read as "no login chosen"
it.effect("asks the checkout's last forge for its account while Git does not answer", () => {
  let git: "answers" | "stalls" | "no remote" = "answers";
  let chosen = true;
  return Effect.gen(function* () {
    const { forCheckout } = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    const read = Effect.map(forCheckout("/repo"), ({ GH_TOKEN }) =>
      GH_TOKEN === undefined ? null : `${GH_TOKEN.label}=${Redacted.value(GH_TOKEN)}`,
    );
    assert.equal(yield* read, "github.com/work=work-token");
    git = "stalls";
    assert.equal(yield* read, "github.com/work=");
    assert.isNull(yield* Effect.map(forCheckout("/other"), ({ GH_TOKEN }) => GH_TOKEN ?? null));
    // The driver reads Settings on every call, so a login turned off there is not named.
    chosen = false;
    assert.isNull(yield* read);
    chosen = true;
    git = "no remote";
    assert.isNull(yield* read);
    git = "stalls";
    assert.isNull(yield* read);
  }).pipe(
    Effect.provide(
      AgentSourceControlEnvironment.layer.pipe(
        Layer.provide(
          Layer.succeed(
            RepositoryIdentityResolver.RepositoryIdentityResolver,
            RepositoryIdentityResolver.RepositoryIdentityResolver.of({
              resolve: (cwd) =>
                git === "stalls"
                  ? Effect.fail(
                      new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }),
                    )
                  : Effect.succeed(
                      git === "no remote"
                        ? null
                        : {
                            canonicalKey: "github.com/acme/web",
                            locator: {
                              source: "git-remote",
                              remoteName: "origin",
                              remoteUrl: "https://github.com/acme/web.git",
                            },
                            provider: github,
                          },
                    ),
            }),
          ),
        ),
        Layer.provide(
          Layer.succeed(
            SourceControlDrivers,
            SourceControlDrivers.of({
              kinds: [github],
              get: () =>
                Effect.succeed({
                  agentEnvironment: (
                    _cwd: string,
                    options?: { readonly repositoryUnread?: boolean },
                  ) =>
                    Effect.succeed(
                      chosen
                        ? {
                            GH_TOKEN: Redacted.make(options?.repositoryUnread ? "" : "work-token", {
                              label: "github.com/work",
                            }),
                          }
                        : {},
                    ),
                } as never),
              loaded: () => [],
            }),
          ),
        ),
      ),
    ),
  );
});
