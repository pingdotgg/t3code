import * as AWS from "@alchemy.run/aws";
import { Glossary, GlossaryTerm } from "@alchemy.run/aws/Glue";
import { expect } from "@alchemy.run/test";
import * as Test from "@alchemy.run/test/Alchemy";
import * as glue from "@distilled.cloud/aws/glue";
import * as Effect from "effect/Effect";

const { test } = Test.make({ providers: AWS.providers() });

const getGlossary = (glossaryId: string) =>
  glue
    .getGlossary({ Identifier: glossaryId })
    .pipe(Effect.catchTag("EntityNotFoundException", () => Effect.succeed(undefined)));

const getTerm = (termId: string) =>
  glue
    .getGlossaryTerm({ Identifier: termId })
    .pipe(Effect.catchTag("EntityNotFoundException", () => Effect.succeed(undefined)));

const bank = (given: {
  readonly description: string;
  readonly overdrawn: { readonly name?: string; readonly short: string; readonly long: string };
  readonly premium: boolean;
}) =>
  Effect.gen(function* () {
    const glossary = yield* Glossary("Bank", { description: given.description });
    const overdrawn = yield* GlossaryTerm("Overdrawn", {
      glossary: glossary.glossaryId,
      name: given.overdrawn.name,
      shortDescription: given.overdrawn.short,
      longDescription: given.overdrawn.long,
    });
    const premium = given.premium
      ? yield* GlossaryTerm("PremiumCustomer", { glossary: glossary.glossaryId })
      : undefined;
    // Enough terms that the glossary's delete follows theirs closely.
    for (const name of ["Account", "Customer", "Balance", "HeldBy"]) {
      yield* GlossaryTerm(name, { glossary: glossary.glossaryId });
    }
    return { glossary, overdrawn, premiumTermId: premium?.termId };
  });

test.provider(
  "create, update, remove a term, delete a glossary",
  (stack) =>
    Effect.gen(function* () {
      yield* stack.destroy();

      const v1 = {
        description: "What the bank's words mean.",
        overdrawn: {
          short: "An account whose balance is below zero.",
          long: "Class: Overdrawn\n    EquivalentTo: Account and (Balance some integer[< 0])",
        },
        premium: true,
      };
      const created = yield* stack.deploy(bank(v1));
      expect(created.glossary.glossaryId).toMatch(/^[a-z0-9]+$/);
      expect(created.overdrawn.glossaryId).toEqual(created.glossary.glossaryId);
      // A term is named after its logical id unless told otherwise.
      expect(created.overdrawn.name).toEqual("Overdrawn");

      const glossary = yield* getGlossary(created.glossary.glossaryId);
      expect(glossary?.Name).toEqual(created.glossary.name);
      expect(glossary?.Description).toEqual(v1.description);
      const term = yield* getTerm(created.overdrawn.termId);
      expect(term?.ShortDescription).toEqual(v1.overdrawn.short);
      expect(term?.LongDescription).toEqual(v1.overdrawn.long);
      expect((yield* getTerm(created.premiumTermId!))?.Name).toEqual("PremiumCustomer");

      // Nothing changed: nothing to do.
      const unchanged = yield* stack.plan(bank(v1));
      expect(unchanged.resources.Bank!.action).toEqual("noop");
      expect(unchanged.resources.Overdrawn!.action).toEqual("noop");

      // Descriptions and a term's name change in place; a term left out is deleted.
      const v2 = {
        description: "The bank's vocabulary.",
        overdrawn: { name: "In the red", short: "Below zero.", long: v1.overdrawn.long },
        premium: false,
      };
      const updated = yield* stack.deploy(bank(v2));
      expect(updated.glossary.glossaryId).toEqual(created.glossary.glossaryId);
      expect(updated.overdrawn.termId).toEqual(created.overdrawn.termId);
      expect((yield* getGlossary(created.glossary.glossaryId))?.Description).toEqual(
        v2.description,
      );
      const renamed = yield* getTerm(created.overdrawn.termId);
      expect(renamed?.Name).toEqual("In the red");
      expect(renamed?.ShortDescription).toEqual("Below zero.");
      expect(renamed?.LongDescription).toEqual(v1.overdrawn.long);
      expect(yield* getTerm(created.premiumTermId!)).toBeUndefined();

      // The glossary goes after its terms: Glue refuses to delete one that has any.
      yield* stack.destroy();
      expect(yield* getTerm(created.overdrawn.termId)).toBeUndefined();
      expect(yield* getGlossary(created.glossary.glossaryId)).toBeUndefined();
    }),
  { tags: ["provider:aws", "provider:aws:glue", "live"] },
);
