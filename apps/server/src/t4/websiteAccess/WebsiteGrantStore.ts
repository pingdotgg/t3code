import {
  WebsiteGrant,
  type WebsiteGrantId,
  WebsiteRecipe,
  type WebsiteRecipeId,
} from "@t3tools/contracts/websiteAccess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";

const STORE_DIR = "t4";
const STORE_FILE = "website-access.json";

const WebsiteAccessStoreFile = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    grants: Schema.Array(WebsiteGrant),
    recipes: Schema.Array(WebsiteRecipe),
  }),
);
type WebsiteAccessStoreData = typeof WebsiteAccessStoreFile.Type;

const decodeStoreFile = Schema.decodeUnknownEffect(WebsiteAccessStoreFile);
const encodeStoreFile = Schema.encodeSync(WebsiteAccessStoreFile);

const EMPTY_DATA: WebsiteAccessStoreData = {
  version: 1,
  grants: [],
  recipes: [],
};

export class WebsiteGrantStoreError extends Schema.TaggedError<WebsiteGrantStoreError>()(
  "WebsiteGrantStoreError",
  {
    operation: Schema.Literals(["read", "write", "decode"]),
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} website access store.`;
  }
}

export class WebsiteGrantStore extends Context.Service<
  WebsiteGrantStore,
  {
    readonly listGrants: Effect.Effect<ReadonlyArray<WebsiteGrant>, WebsiteGrantStoreError>;
    readonly getGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<Option.Option<WebsiteGrant>, WebsiteGrantStoreError>;
    readonly upsertGrant: (
      grant: WebsiteGrant,
    ) => Effect.Effect<WebsiteGrant, WebsiteGrantStoreError>;
    readonly touchGrantLastUsed: (
      grantId: WebsiteGrantId,
      lastUsedAt: string,
    ) => Effect.Effect<void, WebsiteGrantStoreError>;
    readonly deleteGrant: (
      grantId: WebsiteGrantId,
    ) => Effect.Effect<boolean, WebsiteGrantStoreError>;
    readonly listRecipes: Effect.Effect<ReadonlyArray<WebsiteRecipe>, WebsiteGrantStoreError>;
    readonly getRecipe: (
      recipeId: WebsiteRecipeId,
    ) => Effect.Effect<Option.Option<WebsiteRecipe>, WebsiteGrantStoreError>;
    readonly upsertRecipe: (
      recipe: WebsiteRecipe,
    ) => Effect.Effect<WebsiteRecipe, WebsiteGrantStoreError>;
    readonly deleteRecipe: (
      recipeId: WebsiteRecipeId,
    ) => Effect.Effect<boolean, WebsiteGrantStoreError>;
    readonly reload: Effect.Effect<void, WebsiteGrantStoreError>;
  }
>()("t3/t4/websiteAccess/WebsiteGrantStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const filePath = path.join(config.stateDir, STORE_DIR, STORE_FILE);
  const lock = yield* Semaphore.make(1);
  const cache = yield* Ref.make(Option.none<WebsiteAccessStoreData>());

  const readFromDisk = Effect.fn("WebsiteGrantStore.readFromDisk")(function* () {
    const exists = yield* fs
      .exists(filePath)
      .pipe(
        Effect.mapError(
          (cause) => new WebsiteGrantStoreError({ operation: "read", path: filePath, cause }),
        ),
      );
    if (!exists) {
      yield* Ref.set(cache, Option.some(EMPTY_DATA));
      return EMPTY_DATA;
    }
    const raw = yield* fs
      .readFileString(filePath)
      .pipe(
        Effect.mapError(
          (cause) => new WebsiteGrantStoreError({ operation: "read", path: filePath, cause }),
        ),
      );
    const decoded = yield* decodeStoreFile(raw).pipe(
      Effect.mapError(
        (cause) => new WebsiteGrantStoreError({ operation: "decode", path: filePath, cause }),
      ),
    );
    yield* Ref.set(cache, Option.some(decoded));
    return decoded;
  });

  const loadUnlocked = Effect.gen(function* () {
    const cached = yield* Ref.get(cache);
    if (Option.isSome(cached)) return cached.value;
    return yield* readFromDisk();
  });

  const persistUnlocked = Effect.fn("WebsiteGrantStore.persist")(function* (
    data: WebsiteAccessStoreData,
  ) {
    const encoded = encodeStoreFile(data);
    yield* writeFileStringAtomically({ filePath, contents: encoded }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.mapError(
        (cause) => new WebsiteGrantStoreError({ operation: "write", path: filePath, cause }),
      ),
    );
    yield* Ref.set(cache, Option.some(data));
  });

  const modify = <A>(
    mutate: (current: WebsiteAccessStoreData) => readonly [A, WebsiteAccessStoreData],
  ): Effect.Effect<A, WebsiteGrantStoreError> =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* loadUnlocked;
        const [result, next] = mutate(current);
        yield* persistUnlocked(next);
        return result;
      }),
    );

  const listGrants: WebsiteGrantStore["Service"]["listGrants"] = lock
    .withPermits(1)(loadUnlocked.pipe(Effect.map((data) => data.grants)))
    .pipe(Effect.withSpan("WebsiteGrantStore.listGrants"));

  const getGrant: WebsiteGrantStore["Service"]["getGrant"] = Effect.fn(
    "WebsiteGrantStore.getGrant",
  )(function* (grantId) {
    return yield* lock.withPermits(1)(
      loadUnlocked.pipe(
        Effect.map((data) =>
          Option.fromNullishOr(data.grants.find((candidate) => candidate.id === grantId)),
        ),
      ),
    );
  });

  const upsertGrant: WebsiteGrantStore["Service"]["upsertGrant"] = Effect.fn(
    "WebsiteGrantStore.upsertGrant",
  )(function* (grant) {
    return yield* modify((current) => {
      const exists = current.grants.some((candidate) => candidate.id === grant.id);
      const grants = exists
        ? current.grants.map((candidate) => (candidate.id === grant.id ? grant : candidate))
        : [...current.grants, grant];
      return [grant, { ...current, grants }] as const;
    });
  });

  const touchGrantLastUsed: WebsiteGrantStore["Service"]["touchGrantLastUsed"] = Effect.fn(
    "WebsiteGrantStore.touchGrantLastUsed",
  )(function* (grantId, lastUsedAt) {
    yield* modify((current) => {
      const grants = current.grants.map((candidate) =>
        candidate.id === grantId && candidate.status === "active"
          ? { ...candidate, lastUsedAt }
          : candidate,
      );
      return [undefined, { ...current, grants }] as const;
    });
  });

  const deleteGrant: WebsiteGrantStore["Service"]["deleteGrant"] = Effect.fn(
    "WebsiteGrantStore.deleteGrant",
  )(function* (grantId) {
    return yield* modify((current) => {
      const grants = current.grants.filter((candidate) => candidate.id !== grantId);
      const removed = grants.length !== current.grants.length;
      const recipes = current.recipes.filter((recipe) => recipe.grantId !== grantId);
      return [removed, { ...current, grants, recipes }] as const;
    });
  });

  const listRecipes: WebsiteGrantStore["Service"]["listRecipes"] = lock
    .withPermits(1)(loadUnlocked.pipe(Effect.map((data) => data.recipes)))
    .pipe(Effect.withSpan("WebsiteGrantStore.listRecipes"));

  const getRecipe: WebsiteGrantStore["Service"]["getRecipe"] = Effect.fn(
    "WebsiteGrantStore.getRecipe",
  )(function* (recipeId) {
    return yield* lock.withPermits(1)(
      loadUnlocked.pipe(
        Effect.map((data) =>
          Option.fromNullishOr(data.recipes.find((candidate) => candidate.id === recipeId)),
        ),
      ),
    );
  });

  const upsertRecipe: WebsiteGrantStore["Service"]["upsertRecipe"] = Effect.fn(
    "WebsiteGrantStore.upsertRecipe",
  )(function* (recipe) {
    return yield* modify((current) => {
      const exists = current.recipes.some((candidate) => candidate.id === recipe.id);
      const recipes = exists
        ? current.recipes.map((candidate) => (candidate.id === recipe.id ? recipe : candidate))
        : [...current.recipes, recipe];
      return [recipe, { ...current, recipes }] as const;
    });
  });

  const deleteRecipe: WebsiteGrantStore["Service"]["deleteRecipe"] = Effect.fn(
    "WebsiteGrantStore.deleteRecipe",
  )(function* (recipeId) {
    return yield* modify((current) => {
      const recipes = current.recipes.filter((candidate) => candidate.id !== recipeId);
      return [recipes.length !== current.recipes.length, { ...current, recipes }] as const;
    });
  });

  const reload: WebsiteGrantStore["Service"]["reload"] = lock
    .withPermits(1)(
      Ref.set(cache, Option.none()).pipe(Effect.andThen(readFromDisk()), Effect.asVoid),
    )
    .pipe(Effect.withSpan("WebsiteGrantStore.reload"));

  return WebsiteGrantStore.of({
    listGrants,
    getGrant,
    upsertGrant,
    touchGrantLastUsed,
    deleteGrant,
    listRecipes,
    getRecipe,
    upsertRecipe,
    deleteRecipe,
    reload,
  });
});

export const layer = Layer.effect(WebsiteGrantStore, make);
