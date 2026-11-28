import { TeamPreprompt, TeamProvider, TeamSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const RunnerProviderBundle = Schema.Struct({
  teamName: Schema.String,
  provider: TeamProvider,
  skills: Schema.Array(TeamSkill),
  preprompts: Schema.Array(TeamPreprompt),
  assetsRevision: Schema.Number,
});
export type RunnerProviderBundle = typeof RunnerProviderBundle.Type;

const key = "team-runner-provider-catalog";
const catalog = Schema.fromJsonString(Schema.Array(RunnerProviderBundle));
const lock = Semaphore.makeUnsafe(1);

export const loadRunnerProviders = Effect.fn("RunnerProviderCatalog.load")(function* (
  store: ServerSecretStore.ServerSecretStore["Service"],
) {
  const bytes = yield* store.get(key);
  return Option.isNone(bytes)
    ? []
    : yield* Schema.decodeEffect(catalog)(new TextDecoder().decode(bytes.value));
});

export const saveRunnerProvider = Effect.fn("RunnerProviderCatalog.save")(
  function* (store: ServerSecretStore.ServerSecretStore["Service"], bundle: RunnerProviderBundle) {
    const { provider, assetsRevision } = bundle;
    const bundles = yield* loadRunnerProviders(store);
    const existing = bundles.find(
      (entry) =>
        entry.provider.teamId === provider.teamId &&
        entry.provider.providerInstanceId === provider.providerInstanceId,
    );
    if (
      existing?.provider.updatedAt === provider.updatedAt &&
      existing.assetsRevision === assetsRevision
    )
      return false;
    const next = bundles.filter(
      (entry) => entry.provider.teamId === provider.teamId && entry !== existing,
    );
    yield* store.set(
      key,
      new TextEncoder().encode(yield* Schema.encodeEffect(catalog)([...next, bundle])),
    );
    return true;
  },
  (effect) => lock.withPermits(1)(effect),
);
