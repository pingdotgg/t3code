import type { PullRequestCheck } from "@t3tools/contracts";
import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { PullRequestChecksPopover } from "./PullRequestChecksPopover.ts";

const check = (
  name: string,
  status: PullRequestCheck["status"],
  url: string | null = null,
): PullRequestCheck => ({ name, status, description: null, url });

const testLayer = Layer.mergeAll(
  TestHost.layer(),
  TestHtmlHost.layer(),
  SourceControlApiFixtures.layerMemory,
);

const props = {
  checksState: "failing" as const,
  checks: [
    check("lint", "success"),
    check("unit-tests", "failure", "https://ci.example/runs/1"),
    check("e2e", "pending"),
    check("deploy", "action-required", "https://github.com/o/r/actions/runs/9"),
  ],
  reference: null,
  stale: false,
  variant: "summary" as const,
  label: null,
  align: "start" as const,
  triggerClass: null,
};

describe("PullRequestChecksPopover", () => {
  it.effect(
    "lists what needs attention and what runs first, the passed ones behind Show all, as apps/web",
    () =>
      Effect.gen(function* () {
        const play = yield* HtmlPlay.make(underI18n(PullRequestChecksPopover), props);
        const trigger = HtmlLocator.role("button", { name: "Open checks: 1 of 4 failing" });
        yield* play.expect(trigger).toHaveText("1 of 4 failing");
        yield* play.click(trigger);
        yield* play.expect(Locator.text("Some checks were not successful")).toExist();
        yield* play
          .expect(Locator.attr("data-check-status", "failure"))
          .toHaveText(/^unit-testsFailedDetails$/);
        // A workflow run waiting on a maintainer says so.
        yield* play
          .expect(Locator.attr("data-check-status", "action-required"))
          .toHaveText(/^deployAwaiting approvalDetails$/);
        yield* play.expect(Locator.attr("data-check-status", "pending")).toHaveText(/^e2eRunning$/);
        yield* play.expect(Locator.attr("data-check-status", "success")).toBeAbsent();
        yield* play.click(HtmlLocator.role("button", { name: "Show all" }));
        yield* play.expect(Locator.attr("data-check-status", "success")).toHaveText(/^lintPassed$/);
        yield* play.expect(HtmlLocator.role("button", { name: "Show less" })).toExist();
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a count names how many run, and stale checks say to refresh instead", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(PullRequestChecksPopover), {
        ...props,
        checksState: "pending",
        checks: [check("lint", "success"), check("e2e", "pending"), check("unit", "pending")],
        variant: "count",
      });
      yield* play
        .expect(HtmlLocator.role("button", { name: "Open checks: 2 of 3 running" }))
        .toHaveText("2 running");

      const stale = yield* HtmlPlay.make(underI18n(PullRequestChecksPopover), {
        ...props,
        stale: true,
      });
      yield* stale.click(
        HtmlLocator.role("button", { name: "Open checks: Some checks were not successful" }),
      );
      yield* stale
        .expect(
          Locator.text("Check details are out of date. Refresh the pull request to update them."),
        )
        .toExist();
      yield* stale.expect(Locator.text("unit-tests")).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
  );
});
