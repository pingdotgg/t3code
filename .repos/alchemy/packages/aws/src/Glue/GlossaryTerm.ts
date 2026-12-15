import * as glue from "@distilled.cloud/aws/glue";
import { Unowned } from "alchemy/AdoptPolicy";
import { isResolved } from "alchemy/Diff";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { Providers } from "../Providers.ts";
import { retryWhileConcurrentModification } from "./internal.ts";

export interface GlossaryTermProps {
  /**
   * The id of the glossary the term belongs to (`glossary.glossaryId`).
   * Changing it replaces the term.
   */
  glossary: string;
  /**
   * The term, unique within its glossary. Changing it renames the term in
   * place.
   * @default the resource's logical id
   */
  name?: string;
  /**
   * What the term means in a sentence or two, up to 1024 characters. Shown
   * in listings and search results.
   */
  shortDescription?: string;
  /**
   * The full definition, up to 4096 characters. Glue has no way to take a
   * description away: leaving one out keeps what is there.
   */
  longDescription?: string;
}

export interface GlossaryTerm extends Resource<
  "AWS.Glue.GlossaryTerm",
  GlossaryTermProps,
  {
    /** The id Glue gave the term. */
    termId: string;
    /** The id of the glossary the term belongs to. */
    glossaryId: string;
    /** The term. */
    name: string;
    /** The short description, as observed. */
    shortDescription: string | undefined;
    /** The long description, as observed. */
    longDescription: string | undefined;
  },
  {},
  Providers,
  GlossaryTermLookup
> {}

/**
 * Props for {@link GlossaryTerm.lookup}: find a term this stack doesn't
 * manage.
 */
export interface GlossaryTermLookup {
  /** The id of the glossary the term belongs to. */
  glossary: string;
  /** The term. */
  name: string;
}

/**
 * A term of a business glossary in the AWS Glue Data Catalog: a word and
 * what it means. Glue's catalog search finds terms, and a term can be
 * attached to the tables and columns it describes.
 *
 * A term carries no tags, so one that already exists under the same name
 * in the glossary is never taken over unless the deploy runs with
 * `--adopt`.
 * ### Creating Terms
 * **Example:** A term with both descriptions
 * ```typescript
 * yield* AWS.Glue.GlossaryTerm("Overdrawn", {
 *   glossary: glossary.glossaryId,
 *   shortDescription: "An account whose balance is below zero.",
 *   longDescription: "Class: Overdrawn\n    EquivalentTo: Account and (Balance some integer[< 0])",
 * });
 * ```
 *
 * **Example:** A term named differently from its logical id
 * ```typescript
 * yield* AWS.Glue.GlossaryTerm("HeldBy", {
 *   glossary: glossary.glossaryId,
 *   name: "Held by",
 *   shortDescription: "The customer who holds an account.",
 * });
 * ```
 *
 * ### Looking up an existing term
 * `GlossaryTerm.lookup` references a term Alchemy doesn't manage, found by
 * its glossary and `name`. It is read during plan/deploy and never created,
 * updated or deleted.
 *
 * **Example:** Read a term's definition
 * ```typescript
 * const overdrawn = AWS.Glue.GlossaryTerm.lookup({
 *   glossary: glossary.glossaryId,
 *   name: "Overdrawn",
 * });
 * ```
 *
 * @resource
 */
export const GlossaryTerm = Resource<GlossaryTerm>("AWS.Glue.GlossaryTerm");

/** A term that was just created or updated could not be read back. */
class GlossaryTermMissing extends Data.TaggedError("AWS.Glue.GlossaryTermMissing")<{
  readonly message: string;
}> {}

export const GlossaryTermProvider = () =>
  Provider.effect(
    GlossaryTerm,
    Effect.gen(function* () {
      const byId = (termId: string) =>
        glue
          .getGlossaryTerm({ Identifier: termId })
          .pipe(Effect.catchTag("EntityNotFoundException", () => Effect.undefined));

      // Glue reads a term by id only: a name is found by listing its glossary.
      const byName = (glossaryId: string, name: string) =>
        glue.listGlossaryTerms.pages({ GlossaryIdentifier: glossaryId }).pipe(
          Stream.flatMap((page) => Stream.fromIterable(page.Items ?? [])),
          Stream.filter((item) => item.Name === name),
          Stream.runHead,
          Effect.flatMap((found) =>
            found._tag === "Some" && found.value.Id !== undefined
              ? byId(found.value.Id)
              : Effect.undefined,
          ),
        );

      const attrsOf = (term: glue.GetGlossaryTermResponse, glossaryId: string) => ({
        termId: term.Id!,
        glossaryId: term.GlossaryId ?? glossaryId,
        name: term.Name!,
        shortDescription: term.ShortDescription || undefined,
        longDescription: term.LongDescription || undefined,
      });

      return GlossaryTerm.Provider.of({
        stables: ["termId", "glossaryId"],

        // Every term of every glossary: Glue lists terms one glossary at a time.
        list: () =>
          glue.listGlossaries.pages({}).pipe(
            Stream.flatMap((page) => Stream.fromIterable(page.Items ?? [])),
            Stream.flatMap((glossary) =>
              glue.listGlossaryTerms.pages({ GlossaryIdentifier: glossary.Id! }).pipe(
                Stream.flatMap((page) => Stream.fromIterable(page.Items ?? [])),
                Stream.map((term) => ({
                  termId: term.Id!,
                  glossaryId: glossary.Id!,
                  name: term.Name!,
                  shortDescription: term.ShortDescription || undefined,
                  longDescription: undefined,
                })),
              ),
            ),
            Stream.runCollect,
            Effect.map((terms) => Array.from(terms)),
          ),

        lookup: Effect.fn(function* ({ glossary, name }) {
          const found = yield* byName(glossary, name);
          return found === undefined ? undefined : attrsOf(found, glossary);
        }),

        read: Effect.fn(function* ({ id, olds, output }) {
          if (output !== undefined) {
            const found = yield* byId(output.termId);
            return found === undefined ? undefined : attrsOf(found, output.glossaryId);
          }
          if (olds === undefined) return undefined;
          // Nothing marks a term as ours: one found by name alone is not.
          const found = yield* byName(olds.glossary, olds.name ?? id);
          return found === undefined ? undefined : Unowned(attrsOf(found, olds.glossary));
        }),

        diff: Effect.fn(function* ({ news, olds }) {
          if (!isResolved(news)) return undefined;
          if (olds.glossary !== news.glossary) return { action: "replace" } as const;
          // name and descriptions are updated in place
        }),

        reconcile: Effect.fn(function* ({ id, news, output, session }) {
          const name = news.name ?? id;

          // 1. OBSERVE
          let found =
            (output === undefined ? undefined : yield* byId(output.termId)) ??
            (yield* byName(news.glossary, name));

          // 2. ENSURE
          if (found === undefined) {
            yield* glue
              .createGlossaryTerm({
                GlossaryIdentifier: news.glossary,
                Name: name,
                ShortDescription: news.shortDescription,
                LongDescription: news.longDescription,
              })
              .pipe(
                Effect.catchTag("AlreadyExistsException", () => Effect.void),
                retryWhileConcurrentModification,
              );
            found = yield* byName(news.glossary, name);
          } else if (
            found.Name !== name ||
            (news.shortDescription !== undefined &&
              found.ShortDescription !== news.shortDescription) ||
            (news.longDescription !== undefined && found.LongDescription !== news.longDescription)
          ) {
            // 3. SYNC
            yield* glue
              .updateGlossaryTerm({
                Identifier: found.Id!,
                Name: name,
                ShortDescription: news.shortDescription,
                LongDescription: news.longDescription,
              })
              .pipe(retryWhileConcurrentModification);
            found = yield* byId(found.Id!);
          }
          if (found === undefined) {
            return yield* Effect.die(
              new GlossaryTermMissing({ message: `${name} could not be read back from Glue.` }),
            );
          }

          yield* session.note(name);
          return attrsOf(found, news.glossary);
        }),

        delete: Effect.fn(function* ({ output }) {
          // Deleting a term that is gone succeeds.
          yield* glue
            .deleteGlossaryTerm({ Identifier: output.termId })
            .pipe(retryWhileConcurrentModification);
        }),
      });
    }),
  );
