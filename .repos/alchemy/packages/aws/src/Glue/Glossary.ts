import * as glue from "@distilled.cloud/aws/glue";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import { createPhysicalName } from "alchemy/PhysicalName";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import type { Providers } from "../Providers.ts";
import { retryWhileConcurrentModification } from "./internal.ts";

export interface GlossaryProps {
  /**
   * Name of the glossary, unique in the account and region. Changing it
   * renames the glossary in place.
   * @default a generated physical name
   */
  name?: string;
  /**
   * What the glossary covers, up to 2048 characters. Glue has no way to
   * take a description away: leaving this out keeps the one there is.
   */
  description?: string;
}

export interface Glossary extends Resource<
  "AWS.Glue.Glossary",
  GlossaryProps,
  {
    /** The id Glue gave the glossary. Terms are created under it. */
    glossaryId: string;
    /** The glossary's name. */
    name: string;
    /** The glossary's description, as observed. */
    description: string | undefined;
  },
  {},
  Providers,
  GlossaryLookup
> {}

/**
 * Props for {@link Glossary.lookup}: find a glossary this stack doesn't
 * manage.
 */
export interface GlossaryLookup {
  /** The name of the existing glossary. */
  name: string;
}

/**
 * A business glossary in the AWS Glue Data Catalog: a named set of terms
 * that say what the words used across your tables mean. Terms are found by
 * Glue's catalog search and can be attached to tables and columns.
 *
 * A glossary carries no tags, so one that already exists under the same
 * name is never taken over unless the deploy runs with `--adopt`.
 * ### Creating Glossaries
 * **Example:** A glossary and a term
 * ```typescript
 * import * as AWS from "@alchemy.run/aws";
 *
 * const glossary = yield* AWS.Glue.Glossary("Bank", {
 *   description: "What the bank's words mean.",
 * });
 *
 * yield* AWS.Glue.GlossaryTerm("Overdrawn", {
 *   glossary: glossary.glossaryId,
 *   shortDescription: "An account whose balance is below zero.",
 * });
 * ```
 *
 * ### Looking up an existing glossary
 * `Glossary.lookup` references a glossary Alchemy doesn't manage, found by
 * `name`. It is read during plan/deploy and never created, updated or
 * deleted.
 *
 * **Example:** Add a term to an existing glossary
 * ```typescript
 * const glossary = AWS.Glue.Glossary.lookup({ name: "company" });
 *
 * yield* AWS.Glue.GlossaryTerm("Overdrawn", {
 *   glossary: glossary.glossaryId,
 * });
 * ```
 *
 * @resource
 */
export const Glossary = Resource<Glossary>("AWS.Glue.Glossary");

/** A glossary that was just created or updated could not be read back. */
class GlossaryMissing extends Data.TaggedError("AWS.Glue.GlossaryMissing")<{
  readonly message: string;
}> {}

export const GlossaryProvider = () =>
  Provider.effect(
    Glossary,
    Effect.gen(function* () {
      const createName = Effect.fn(function* (id: string, props: { name?: string | undefined }) {
        return props.name ?? (yield* createPhysicalName({ id, maxLength: 256 }));
      });

      const byId = (glossaryId: string) =>
        glue
          .getGlossary({ Identifier: glossaryId })
          .pipe(Effect.catchTag("EntityNotFoundException", () => Effect.undefined));

      // Glue reads a glossary by id only: a name is found by listing.
      const byName = (name: string) =>
        glue.listGlossaries.pages({}).pipe(
          Stream.flatMap((page) => Stream.fromIterable(page.Items ?? [])),
          Stream.filter((item) => item.Name === name),
          Stream.runHead,
          Effect.map((found) => (found._tag === "Some" ? found.value : undefined)),
        );

      const attrsOf = (glossary: {
        Id?: string | undefined;
        Name?: string | undefined;
        Description?: string | undefined;
      }) => ({
        glossaryId: glossary.Id!,
        name: glossary.Name!,
        description: glossary.Description || undefined,
      });

      return Glossary.Provider.of({
        stables: ["glossaryId"],

        list: () =>
          glue.listGlossaries.pages({}).pipe(
            Stream.runCollect,
            Effect.map((pages) =>
              Array.from(pages)
                .flatMap((page) => page.Items ?? [])
                .map(attrsOf),
            ),
          ),

        lookup: Effect.fn(function* ({ name }) {
          const found = yield* byName(name);
          return found === undefined ? undefined : attrsOf(found);
        }),

        read: Effect.fn(function* ({ id, olds, output }) {
          if (output !== undefined) {
            const found = yield* byId(output.glossaryId);
            return found === undefined ? undefined : attrsOf(found);
          }
          // Nothing marks a glossary as ours: one found by name alone is not.
          const found = yield* byName(yield* createName(id, olds ?? {}));
          return found === undefined ? undefined : Unowned(attrsOf(found));
        }),

        diff: Effect.fn(function* ({ news }) {
          if (!isResolved(news)) return undefined;
          // name and description are both updated in place
        }),

        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          const name = yield* createName(id, news);

          // 1. OBSERVE
          let found =
            (output === undefined ? undefined : yield* byId(output.glossaryId)) ??
            (yield* byName(name));

          // 2. ENSURE
          if (found === undefined) {
            yield* glue.createGlossary({ Name: name, Description: news.description }).pipe(
              Effect.catchTag("AlreadyExistsException", () => Effect.void),
              retryWhileConcurrentModification,
            );
            found = yield* byName(name);
          } else if (
            found.Name !== name ||
            (news.description !== undefined && found.Description !== news.description)
          ) {
            // 3. SYNC
            yield* glue
              .updateGlossary({ Identifier: found.Id!, Name: name, Description: news.description })
              .pipe(retryWhileConcurrentModification);
            found = yield* byId(found.Id!);
          }
          if (found === undefined) {
            return yield* Effect.die(
              new GlossaryMissing({ message: `${name} could not be read back from Glue.` }),
            );
          }

          yield* session.note(name);
          return attrsOf(found);
        }),

        delete: Effect.fn(function* ({ output }) {
          // Deleting a glossary that is gone succeeds. One whose terms were
          // deleted a moment ago is still refused for a few seconds.
          yield* glue.deleteGlossary({ Identifier: output.glossaryId }).pipe(
            Effect.retry({
              while: (e) =>
                e._tag === "ConflictException" || e._tag === "ConcurrentModificationException",
              schedule: Schedule.spaced("2 seconds"),
              times: 10,
            }),
          );
        }),
      });
    }),
  );
