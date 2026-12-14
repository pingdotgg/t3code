import {
  InboxError,
  type InboxDoneInput,
  type InboxListInput,
  type InboxListResult,
  type ProjectId,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ProjectService from "../project/ProjectService.ts";
import * as BuiltInDrivers from "./builtInDrivers.ts";

export class SourceControlInbox extends Context.Service<
  SourceControlInbox,
  {
    readonly list: (input: InboxListInput) => Effect.Effect<InboxListResult, InboxError>;
    readonly done: (input: InboxDoneInput) => Effect.Effect<void, InboxError>;
  }
>()("t3/sourceControl/SourceControlInbox") {}

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const projects = yield* ProjectService.ProjectService;
  const getInbox = Effect.fn("SourceControlInbox.getInbox")(function* () {
    const driver = yield* drivers.get(SourceControlProviderKind.make("github"));
    if (!driver?.inbox) return yield* new InboxError({ reason: "unavailable" });
    return driver.inbox;
  });

  return SourceControlInbox.of({
    list: Effect.fn("SourceControlInbox.list")(function* (input) {
      const inbox = yield* getInbox();
      const [result, shells] = yield* Effect.all(
        [inbox.list(input), projects.listShells().pipe(Effect.orElseSucceed(() => []))],
        { concurrency: 2 },
      );
      const byRepository = new Map<string, ProjectId>();
      for (const shell of shells) {
        const key = shell.repositoryIdentity?.canonicalKey.toLowerCase();
        if (key?.startsWith("github.com/") && !byRepository.has(key)) {
          byRepository.set(key, shell.id);
        }
      }
      const entries = result.entries.map((entry) => {
        const projectId = byRepository.get(`github.com/${entry.repository.toLowerCase()}`);
        return projectId === undefined ? entry : { ...entry, projectId };
      });
      return { ...result, entries, projectId: byRepository.values().next().value ?? null };
    }),
    done: Effect.fn("SourceControlInbox.done")(function* (input) {
      return yield* (yield* getInbox()).done(input);
    }),
  });
});

export const layer = Layer.effect(SourceControlInbox, make);
