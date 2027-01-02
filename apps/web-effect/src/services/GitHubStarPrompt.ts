import {
  GITHUB_STAR_PROMPT_DISMISSED_KEY,
  GITHUB_STAR_PROMPT_SENT_KEY,
  githubStarPromptRepository,
  starPromptServersToStamp,
  type StarPromptServer,
} from "@t3tools/client-runtime/github-star-prompt";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { storedJson } from "../lib/storage.ts";
import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as PromptsSent from "./PromptsSent.ts";
import * as ServerSettingsApi from "./ServerSettingsApi.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";

// apps/web's GitHubStarPrompt stores: a sent-prompt count and a dismissal in local storage, the
// dismissal in client settings (it survives reinstalls) and in every server's settings (it
// follows the user to other clients), plus the server's GitHub account for the star itself.

/** What the star toast's buttons ask for; App posts them, the prompt hears them. */
export const StarPromptChoice = Schema.Literals(["star", "dismiss", "open"]);
export type StarPromptChoice = typeof StarPromptChoice.Type;

export class GitHubStarPrompt extends Context.Service<
  GitHubStarPrompt,
  {
    /** Reports a prompt sent from this client; the prompt counts it. */
    readonly recordPromptSent: (environmentId: EnvironmentId) => Effect.Effect<void>;
    readonly promptsSent: Stream.Stream<EnvironmentId>;
    /** Every enabled environment's view of the dismissal: current, then each change. */
    readonly servers: Stream.Stream<ReadonlyArray<StarPromptServer>>;
    /** The `githubStarPromptDismissed` client setting: current, then each change. */
    readonly clientDismissed: Stream.Stream<boolean>;
    readonly localDismissed: Effect.Effect<boolean>;
    /** Adds a sent prompt to the stored count; null when storage can't keep it. */
    readonly countPrompt: Effect.Effect<number | null>;
    /**
     * Copies the dismissal to local storage, client settings and each connected server that can
     * take it, once per connection.
     */
    readonly saveDismissal: (servers: ReadonlyArray<StarPromptServer>) => Effect.Effect<void>;
    /** Whether the environment's GitHub account starred the repository; null when it can't say. */
    readonly checkStarred: (environmentId: EnvironmentId) => Effect.Effect<boolean | null>;
    /** Stars the repository as the environment's GitHub account; false when it couldn't. */
    readonly star: (environmentId: EnvironmentId) => Effect.Effect<boolean>;
    readonly choose: (choice: StarPromptChoice) => Effect.Effect<void>;
    readonly choices: Stream.Stream<StarPromptChoice>;
  }
>()("@t3tools/web-effect/services/GitHubStarPrompt") {}

export const storedSent = storedJson(GITHUB_STAR_PROMPT_SENT_KEY, Schema.Number);
export const storedDismissed = storedJson(GITHUB_STAR_PROMPT_DISMISSED_KEY, Schema.Boolean);

interface Tracked {
  readonly environmentId: EnvironmentId;
  readonly generation: number | null;
}

const sameTracked = (a: ReadonlyArray<Tracked>, b: ReadonlyArray<Tracked>) =>
  a.length === b.length &&
  a.every(
    (entry, index) =>
      entry.environmentId === b[index]?.environmentId && entry.generation === b[index]?.generation,
  );

export const layer = Layer.effect(
  GitHubStarPrompt,
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    const context = yield* Effect.context<
      EnvironmentServices.EnvironmentServices | ServerSettingsApi.ServerSettingsApi
    >();
    const sent = yield* PromptsSent.PromptsSent;
    const choices = yield* PubSub.unbounded<StarPromptChoice>();
    // A server too old to know the field accepts the patch and drops it: one write per connection.
    const stamped = new Map<EnvironmentId, number>();

    // A connection's generation counts its connects, so a reconnect is a new connection.
    const tracked = environments.entries.pipe(
      Stream.mapAccum(
        () => new Map<EnvironmentId, { connected: boolean; generation: number }>(),
        (previous, entries) => {
          const next = new Map<EnvironmentId, { connected: boolean; generation: number }>();
          const list: Array<Tracked> = [];
          for (const entry of entries) {
            if (entry.enabled === false) continue;
            const before = previous.get(entry.environmentId);
            const connected = entry.phase === "connected";
            const generation =
              (before?.generation ?? 0) + (connected && before?.connected !== true ? 1 : 0);
            next.set(entry.environmentId, { connected, generation });
            list.push({
              environmentId: entry.environmentId,
              generation: connected ? generation : null,
            });
          }
          return [next, [list]];
        },
      ),
      Stream.changesWith(sameTracked),
    );

    const serverOf = ({ environmentId, generation }: Tracked): Stream.Stream<StarPromptServer> => {
      const unknown: StarPromptServer = {
        environmentId,
        generation,
        dismissed: null,
        canWriteSettings: false,
      };
      if (generation === null) return Stream.succeed(unknown);
      return Stream.unwrap(
        Effect.gen(function* () {
          const grants = yield* environments.sessionGrants(environmentId).pipe(
            Effect.orElseSucceed((): Environments.SessionGrants => ({
              authenticated: false,
              scopes: [],
            })),
          );
          const canWriteSettings = grants.scopes.includes(AuthSettingsWriteScope);
          const dismissals = EnvironmentServices.streamInEnvironment(environmentId)(
            Stream.unwrap(
              Effect.map(
                Effect.service(ServerSettingsApi.ServerSettingsApi),
                (api) => api.serverState,
              ),
            ),
          ).pipe(
            Stream.map((state): StarPromptServer => ({
              environmentId,
              generation,
              dismissed: state.settings.githubStarPromptDismissed,
              canWriteSettings,
            })),
            Stream.catchCause(() => Stream.empty),
          );
          return Stream.concat(Stream.succeed({ ...unknown, canWriteSettings }), dismissals);
        }),
      ).pipe(Stream.provideContext(context));
    };

    const servers = tracked.pipe(
      Stream.switchMap((list) =>
        list.length === 0
          ? Stream.succeed<ReadonlyArray<StarPromptServer>>([])
          : Stream.zipLatestAll(...list.map(serverOf)),
      ),
    );

    const repositoryCall = (
      environmentId: EnvironmentId,
      method: typeof WS_METHODS.sourceControlStarred | typeof WS_METHODS.sourceControlStar,
    ) =>
      Effect.flatMap(environments.rpc(environmentId).client, (client) =>
        client[method](githubStarPromptRepository),
      );

    return GitHubStarPrompt.of({
      recordPromptSent: sent.record,
      promptsSent: sent.changes,
      servers,
      clientDismissed: settings.clientSettings.pipe(
        Stream.map((client) => client.githubStarPromptDismissed),
        Stream.changes,
      ),
      localDismissed: Effect.map(storedDismissed.get, (stored) =>
        Option.getOrElse(stored, () => false),
      ),
      countPrompt: Effect.gen(function* () {
        const count = Option.getOrElse(yield* storedSent.get, () => 0) + 1;
        // Storage that can't keep the count can't track it reliably, so the prompt never asks.
        return (yield* storedSent.trySet(count)) ? count : null;
      }),
      saveDismissal: Effect.fn("GitHubStarPrompt.saveDismissal")(function* (list) {
        if (!Option.getOrElse(yield* storedDismissed.get, () => false)) {
          yield* storedDismissed.set(true);
        }
        const client = yield* Stream.runHead(settings.clientSettings);
        if (Option.isSome(client) && !client.value.githubStarPromptDismissed) {
          yield* settings.updateClientSettings({ githubStarPromptDismissed: true });
        }
        yield* Effect.forEach(
          starPromptServersToStamp(list, stamped),
          ({ environmentId, generation }) => {
            stamped.set(environmentId, generation);
            return EnvironmentServices.inEnvironment(environmentId)(
              Effect.flatMap(Effect.service(ServerSettingsApi.ServerSettingsApi), (api) =>
                api.updateServerSettings({ githubStarPromptDismissed: true }),
              ),
            ).pipe(Effect.ignore, Effect.provideContext(context));
          },
          { concurrency: "unbounded", discard: true },
        );
      }),
      checkStarred: Effect.fn("GitHubStarPrompt.checkStarred")(function* (environmentId) {
        return yield* repositoryCall(environmentId, WS_METHODS.sourceControlStarred).pipe(
          Effect.orElseSucceed(() => null),
        );
      }),
      star: Effect.fn("GitHubStarPrompt.star")(function* (environmentId) {
        return yield* repositoryCall(environmentId, WS_METHODS.sourceControlStar).pipe(
          Effect.orElseSucceed(() => false),
        );
      }),
      choose: Effect.fn("GitHubStarPrompt.choose")(function* (choice) {
        yield* PubSub.publish(choices, choice);
      }),
      choices: Stream.fromPubSub(choices),
    });
  }),
);
