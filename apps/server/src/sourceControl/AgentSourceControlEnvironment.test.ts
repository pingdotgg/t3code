import { expect, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as AgentSourceControlEnvironment from "./AgentSourceControlEnvironment.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";

const github = SourceControlProviderKind.make("github");

// regression: #69097 a slow Git must not read as the checkout losing its GitHub login
it.effect("keeps asking the checkout's forge while Git does not answer", () => {
  let gitAnswers = true;
  const gitUnavailable: Array<boolean | undefined> = [];
  const environment = { GH_TOKEN: Redacted.make("work-token") };
  return Effect.gen(function* () {
    const { forCheckout } = yield* AgentSourceControlEnvironment.AgentSourceControlEnvironment;
    expect(yield* forCheckout("/repo")).toBe(environment);
    gitAnswers = false;
    expect(yield* forCheckout("/repo")).toBe(environment);
    expect(yield* forCheckout("/never-read")).toEqual({});
    expect(gitUnavailable).toEqual([false, true]);
  }).pipe(
    Effect.provide(
      AgentSourceControlEnvironment.layer.pipe(
        Layer.provide([
          Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
            resolve: (cwd) =>
              gitAnswers
                ? Effect.succeed({
                    canonicalKey: "github.com/acme/web",
                    locator: {
                      source: "git-remote",
                      remoteName: "origin",
                      remoteUrl: "https://github.com/acme/web.git",
                    },
                    provider: github,
                  })
                : Effect.fail(
                    new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }),
                  ),
          }),
          Layer.succeed(
            BuiltInDrivers.SourceControlDrivers,
            BuiltInDrivers.fromInstances([
              {
                sourceControl: { kind: github },
                agentEnvironment: (_cwd: string, options?: { readonly gitUnavailable?: boolean }) =>
                  Effect.sync(() => {
                    gitUnavailable.push(options?.gitUnavailable);
                    return environment;
                  }),
              } as unknown as SourceControlDriverInstance,
            ]),
          ),
        ]),
      ),
    ),
  );
});
