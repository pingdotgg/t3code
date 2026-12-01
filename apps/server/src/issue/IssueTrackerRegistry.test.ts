import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import { HttpClient } from "effect/http";
import { IssueTrackerKind } from "@t3tools/contracts";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import * as Registry from "./IssueTrackerRegistry.ts";
import { IssuesToolkit } from "../mcp/toolkits/issues/tools.ts";

describe("Redmine issue integration", () => {
  it.effect("recognizes an issue on a self-hosted Redmine site", () =>
    Effect.gen(function* () {
      const registry = yield* Registry.make.pipe(
        Effect.provideService(BuiltInDrivers.SourceControlDrivers, []),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.never),
        ),
        Effect.provideService(IssueTrackerHost.IssueTrackerHost, {
          credentials: { get: () => Effect.succeedNone },
        }),
      );
      const api = registry.standalone.find((api) => api.kind === IssueTrackerKind.make("redmine"));
      expect(api?.parseIssueUrl(new URL("https://redmine.example.com/issues/42"))).toMatchObject({
        key: "42",
        workspace: "https://redmine.example.com",
      });
    }),
  );

  it("offers watches and an explicit way to stop them", () => {
    expect(Object.keys(IssuesToolkit.tools)).toEqual(
      expect.arrayContaining(["watch_issue", "unwatch_issue"]),
    );
  });
});
