import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { MoorageWorkActor, MoorageWorkItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../../config.ts";
import * as ProductsDatabase from "../products/ProductsDatabase.ts";
import * as ProductStore from "../products/ProductStore.ts";
import * as WorkDatabase from "./WorkDatabase.ts";
import * as WorkStore from "./WorkStore.ts";

const layer = WorkStore.layer.pipe(
  Layer.provide(WorkDatabase.layerMemory),
  Layer.provideMerge(ProductStore.layer.pipe(Layer.provide(ProductsDatabase.layerMemory))),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "moorage-work-test-" }).pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
    ),
  ),
);

const PERSON: MoorageWorkActor = { type: "person", name: null };
const AGENT: MoorageWorkActor = { type: "agent", name: "Builder" };
const COMMIT = "a".repeat(40);

const withProject = Effect.gen(function* () {
  const products = yield* ProductStore.ProductStore;
  const product = yield* products.addProduct({ name: "Wayfarer", areas: ["sharing"] });
  return yield* products.addProject({
    product: product.slug,
    repository: "github.com/example/wayfarer-app",
  });
});

/** An item as Moorage keeps one, with invented words: decisions, landings, notes and links. */
const copied = (by: MoorageWorkActor): MoorageWorkItem => ({
  id: "0190a6c1-0000-7000-8000-000000000001",
  number: 7040,
  aliases: ["3893"],
  kind: "story",
  title: "A trip can be shared with a link that ends",
  state: "landed",
  product: "wayfarer",
  project: "wayfarer-app",
  parent: null,
  rank: 2.5,
  area: "sharing",
  tags: [],
  priority: "p1",
  size: "m",
  risk: "low",
  impact: "Everybody who shares a trip.",
  origin: "Asked for in a planning thread.",
  owner: by,
  collaborators: [{ type: "agent", name: "Builder", client: "Run agent" }],
  problem: { statement: "Links never end.", expectedOutcome: "A link ends after a week." },
  scope: { included: "The link.", excluded: "Accounts." },
  approach: "Store an end time with the link.",
  requirements: [
    { id: 1, text: "A link ends after seven days.", deferred: false },
    { id: 3, text: "The owner chooses how long.", deferred: true },
  ],
  acceptance: [{ id: 2, text: "A week-old link does not open.", covers: [1] }],
  nextRequirementId: 4,
  nextAcceptanceId: 3,
  covers: [],
  touches: [{ kind: "layer", value: "storage" }],
  revision: 8,
  archived: false,
  createdBy: by,
  createdAt: 1_797_000_000_000,
  updatedAt: 1_797_000_900_000,
  goal: null,
  hold: {
    kind: "owner",
    words: "wait for the new sharing page",
    question: null,
    reason: "The page changes first.",
    exemptions: [{ number: 7041, words: "this one can go" }],
    by,
    at: 1_797_000_100_000,
  },
  trigger: { condition: "after 7039 lands", by, at: 1_797_000_100_000 },
  gateHistory: [
    { gate: "hold", action: "set", text: "The page changes first.", question: null, by, at: 1 },
  ],
  decisions: [
    {
      sequence: 1,
      status: "accepted",
      way: "owner_words",
      words: "yes build it",
      correctsNumber: null,
      correctsLine: null,
      by,
      at: 1_797_000_200_000,
    },
  ],
  landings: [
    {
      sequence: 1,
      line: 2,
      commit: COMMIT,
      revision: 7,
      task: null,
      standing: "current",
      by,
      at: 1_797_000_800_000,
    },
  ],
  notes: [{ sequence: 4, text: "Started on a branch.", by, at: 1_797_000_300_000 }],
  timeline: [
    {
      sequence: 1,
      from: null,
      to: "proposed",
      revision: 1,
      by,
      at: 1_797_000_000_000,
      why: null,
      decision: null,
      fact: null,
    },
    {
      sequence: 2,
      from: "accepted",
      to: "landed",
      revision: 8,
      by,
      at: 1_797_000_900_000,
      why: null,
      decision: null,
      fact: { kind: "pull_request", reference: "https://github.com/example/wayfarer-app/pull/7" },
    },
  ],
  links: [{ type: "successor", number: 7041, reason: "Both change the page.", by, at: 2 }],
  development: [
    {
      kind: "pull_request",
      url: "https://github.com/example/wayfarer-app/pull/7",
      state: "merged",
      title: null,
      by,
      at: 3,
    },
  ],
  reviewFlags: [{ requirement: 2, change: "reworded", at: 4 }],
  done: null,
});

describe("WorkStore", () => {
  it.effect("keeps an item copied from elsewhere exactly, and numbers new ones after it", () =>
    Effect.gen(function* () {
      yield* withProject;
      const work = yield* WorkStore.WorkStore;
      const item = copied({ type: "person", name: "Local operator", id: "p-1" });
      yield* work.put({ items: [item] });
      assert.deepStrictEqual((yield* work.get(7040)).item, item);

      const made = yield* work.create(
        { project: "wayfarer-app", kind: "story", title: "Next" },
        PERSON,
      );
      assert.strictEqual(made.number, 7041);
      const taken = yield* work.put({ items: [{ ...item, id: "other" }] }).pipe(Effect.flip);
      assert.deepInclude(taken, { _tag: "MoorageWorkRejectedError", reason: "number-taken" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("lets only a person decide, keeps their words, and never overwrites a change", () =>
    Effect.gen(function* () {
      yield* withProject;
      const work = yield* WorkStore.WorkStore;
      const story = yield* work.create(
        { project: "wayfarer-app", kind: "story", title: "Share", area: "sharing" },
        PERSON,
      );
      const byAgent = yield* work
        .decide(
          { number: story.number, expectedRevision: 1, decision: "accept", words: "ok" },
          AGENT,
        )
        .pipe(Effect.flip);
      assert.strictEqual(byAgent._tag, "MoorageWorkRejectedError");
      const noWords = yield* work
        .decide({ number: story.number, expectedRevision: 1, decision: "accept" }, PERSON)
        .pipe(Effect.flip);
      assert.deepInclude(noWords, { reason: "words-required" });

      yield* work.update({ number: story.number, expectedRevision: 1, title: "Mine" }, PERSON);
      const stale = yield* work
        .update({ number: story.number, expectedRevision: 1, title: "Theirs" }, PERSON)
        .pipe(Effect.flip);
      assert.strictEqual(stale._tag, "MoorageWorkChangedError");

      const accepted = yield* work.decide(
        { number: story.number, expectedRevision: 2, decision: "accept", words: "build it" },
        PERSON,
      );
      assert.strictEqual(accepted.state, "accepted");
      assert.deepInclude(accepted.decisions[0], { words: "build it", by: PERSON });
      assert.deepInclude(accepted.timeline.at(-1), { from: "proposed", to: "accepted" });
      const done = yield* work
        .markDone({ number: story.number, expectedRevision: 3 }, PERSON)
        .pipe(Effect.flip);
      assert.deepInclude(done, { reason: "move-not-allowed" });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("moves a Story to Merged once every line's landing is merged", () =>
    Effect.gen(function* () {
      yield* withProject;
      const work = yield* WorkStore.WorkStore;
      const story = yield* work.create(
        {
          project: "wayfarer-app",
          kind: "story",
          title: "Share",
          requirements: [{ text: "Links end.", deferred: false }],
          acceptance: [
            { text: "An old link fails.", covers: [1] },
            { text: "A new link opens.", covers: [1] },
          ],
        },
        PERSON,
      );
      yield* work.decide(
        { number: story.number, expectedRevision: 1, decision: "accept", words: "yes" },
        PERSON,
      );
      const pullRequest = "https://github.com/example/wayfarer-app/pull/9";
      yield* work.recordLanding(
        { number: story.number, line: 1, commit: COMMIT, pullRequest },
        AGENT,
      );
      const notYet = yield* work.recordMerged({ pullRequest, commits: [COMMIT] }, AGENT);
      assert.deepStrictEqual(notYet.moved, []);
      const landed = yield* work.recordLanding(
        { number: story.number, line: 2, commit: COMMIT },
        AGENT,
      );
      assert.strictEqual(landed.state, "landed");
      assert.deepInclude(landed.timeline.at(-1), {
        fact: { kind: "pull_request", reference: pullRequest },
      });

      // A reworded line no longer stands behind the Merged state.
      const reworded = yield* work.update(
        {
          number: story.number,
          expectedRevision: landed.revision,
          acceptance: [
            { id: 1, text: "An old link fails.", covers: [1] },
            { id: 2, text: "A new link opens at once.", covers: [1] },
          ],
        },
        PERSON,
      );
      assert.strictEqual(reworded.state, "in_progress");
    }).pipe(Effect.provide(layer)),
  );
});
