import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";

import * as Fiber from "effect/Fiber";
import * as HostedSite from "./HostedSite.ts";

const project = ProjectId.make("company-a");
const allow = () => Promise.resolve(true);
const task = "site:supplier\nWhich quote expires first?";

it.effect("requires an explicit single alias and an active browser in this environment", () =>
  Effect.gen(function* () {
    const sites = yield* HostedSite.HostedSite;
    const prepare = (text: string) => HostedSite.prepare(project, text, allow, sites.read);
    const message = "Look at this example\nsite:demo\nHello";
    assert.equal((yield* prepare(message)).text, message);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* sites.bind(async ({ alias, projectId }) => {
          assert.equal(alias, "supplier");
          assert.equal(projectId, project);
          return { text: "quote".repeat(8000), valid: allow };
        });
        for (const bad of [
          "site:supplier",
          "site:../demo\nhello",
          "site:a b\nwhat?",
          "site:supplier\n ",
        ])
          yield* Effect.flip(prepare(bad));
        const result = yield* prepare(task);
        assert.include(result.text, "Which quote expires first?");
        assert.include(result.text, "quote".repeat(2400));
        assert.notInclude(result.text, "quote".repeat(2401));
      }),
    );
    yield* Effect.flip(prepare(task));
  }).pipe(Effect.provide(HostedSite.layer)),
);

it.effect("rechecks the company and grant before sending and hides browser errors", () =>
  Effect.gen(function* () {
    let site = true;
    let company = true;
    const prepare = () =>
      HostedSite.prepare(
        project,
        task,
        async () => company,
        async () => ({
          text: "Acme quotes",
          valid: async () => site,
        }),
      );
    const result = yield* prepare();
    site = false;
    assert.isFalse(yield* Effect.promise(result.authorize));
    yield* Effect.flip(prepare());
    site = true;
    company = false;
    assert.isFalse(yield* Effect.promise(result.authorize));
    yield* Effect.flip(prepare());
    const error = yield* Effect.flip(
      HostedSite.prepare(project, task, allow, async () => {
        throw new Error("private account");
      }),
    );
    assert.notInclude(error, "private account");
  }),
);

it.effect("stopping the turn aborts the page capture", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<AbortSignal>();
    const fiber = yield* HostedSite.prepare(project, task, allow, ({ signal }) => {
      started.resolve(signal);
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason)),
      );
    }).pipe(Effect.forkChild);
    const signal = yield* Effect.promise(() => started.promise);
    yield* Fiber.interrupt(fiber);
    assert.isTrue(signal.aborted);
  }),
);
