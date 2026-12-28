import { expect, it } from "@effect/vitest";
import { EventId } from "@t3tools/contracts/baseSchemas";
import {
  formatMessageUri,
  formatReferenceToken,
  formatReferenceUri,
} from "@t3tools/shared/pipelineReferences";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Crystals from "../crystal/service.ts";
import { addThread, layerKnowledgeTest, saveMessage } from "../knowledge.testkit.ts";
import { buildReferencedObjectsContext, TurnReferences } from "./context.ts";
import * as Links from "./links.ts";
import * as Registry from "./registry.ts";
import * as Scratch from "./scratch.ts";

const key = "pipeline://bws/BILLING_KEY";
const ticket = "pipeline://feishu/INTAKE-1";

it.effect(
  "indexes settled projections, deduplicates aliases and repeats, follows edits, and reaps deletes",
  () =>
    Effect.gen(function* () {
      const links = yield* Links.ReferenceLinks;
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const thread = yield* addThread("thread", "Reference conversation");
      const first = formatMessageUri(thread.id, "first");
      const old = "a".repeat(125);
      const tail = "z".repeat(125);
      yield* saveMessage({
        threadId: thread.id,
        id: "first",
        text: `${old} @[Key](alma://bws/BILLING_KEY) ${tail} @[repeat](${key}) @[me](${first})`,
      });
      expect(yield* links.drain()).toBe(1);
      expect(yield* links.counts([key, first])).toEqual(new Map([[key, 1]]));
      const [backlink] = yield* links.backlinks(key);
      expect(backlink).toMatchObject({
        fromUri: first,
        label: "Key",
        role: "user",
        threadId: thread.id,
        threadTitle: "Reference conversation",
        messageId: "first",
        source: "message",
        excerpt: {
          before: "…" + old.slice(-89) + " ",
          match: "@Key",
          after: " " + tail.slice(0, 89) + "…",
        },
      });

      yield* saveMessage({
        threadId: thread.id,
        id: "first",
        eventId: "edit",
        text: `Now @[intake](${ticket})`,
      });
      yield* saveMessage({
        threadId: thread.id,
        id: "reply",
        role: "assistant",
        streaming: true,
        text: `@[Key](${key})`,
      });
      expect(yield* links.drain()).toBe(1);
      expect(yield* links.backlinks(key)).toEqual([]);
      expect(yield* links.backlinks(ticket)).toMatchObject([
        { messageId: "first", excerpt: { match: "@intake" } },
      ]);
      yield* saveMessage({
        threadId: thread.id,
        id: "reply",
        eventId: "settled",
        role: "assistant",
        text: `Final @[Key](${key})`,
      });
      expect(yield* links.drain()).toBe(1);
      expect(yield* links.backlinks(key)).toMatchObject([
        { messageId: "reply", role: "assistant" },
      ]);
      yield* links.addManual({ fromUri: ticket, toUri: formatMessageUri(thread.id, "reply") });
      yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'reply'`;
      expect(yield* links.backlinks(key)).toEqual([]);
      expect(yield* links.outlinks(ticket)).toEqual([]);
      const now = yield* DateTime.now;
      yield* links.addManual({ fromUri: key, toUri: formatReferenceUri("thread", thread.id) });
      yield* sink.write({
        events: [
          {
            id: EventId.make("thread-deleted"),
            type: "thread.deleted",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...thread, deletedAt: now },
          },
        ],
      });
      expect(yield* links.backlinks(ticket)).toEqual([]);
      expect(yield* links.outlinks(key)).toEqual([]);
      expect(yield* links.drain()).toBe(0);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "indexes snippet bodies and replacements while retaining separate manual edges, then reaps on object delete",
  () =>
    Effect.gen(function* () {
      const scratch = yield* Scratch.ScratchReferences;
      const links = yield* Links.ReferenceLinks;
      const registry = yield* Registry.ReferenceRegistry;
      yield* addThread("t");
      const originalBody = `Read @[Key](${key})`;
      const { id } = yield* scratch.editSnippet({
        action: "save",
        threadId: "t",
        title: "Original",
        text: originalBody,
      });
      const uri = formatReferenceUri("snippet", id);
      yield* links.addManual({ fromUri: uri, toUri: key, label: "uses" });
      yield* links.addManual({ fromUri: uri, toUri: ticket });
      const invalid = yield* Effect.flip(links.addManual({ fromUri: uri, toUri: uri }));
      expect(invalid).toMatchObject({ code: "invalid_uri" });
      expect(yield* links.outlinks(uri)).toHaveLength(3);
      expect(yield* links.backlinks(key)).toMatchObject([
        { fromUri: uri, source: "body", excerpt: { match: "@Key" } },
        { fromUri: uri, source: "manual", label: "uses" },
      ]);
      expect(yield* registry.search({ q: "snippet:read" }, {})).toMatchObject([{ uri }]);
      expect(
        yield* scratch.editSnippet({
          action: "save",
          id,
          threadId: "t",
          title: "Ledger notes",
          text: originalBody,
        }),
      ).toEqual({ id });
      expect(yield* registry.search({ q: "snippet:ledger" }, {})).toMatchObject([
        { uri, title: "Ledger notes" },
      ]);
      expect((yield* registry.resolve(uri, true, {})).body).toBe(originalBody);
      yield* scratch.editSnippet({
        action: "save",
        id,
        threadId: "t",
        title: "陪我读",
        text: `New @[intake](${ticket})`,
      });
      expect(yield* registry.search({ q: "snippet:陪我读" }, {})).toMatchObject([
        { uri, title: "陪我读" },
      ]);
      expect(yield* registry.search({ q: "snippet:nomatch" }, {})).toEqual([]);
      expect((yield* registry.resolve(uri, true, {})).body).toBe(`New @[intake](${ticket})`);
      expect(yield* links.backlinks(key)).toMatchObject([{ source: "manual" }]);
      yield* links.removeManual({ fromUri: uri, toUri: ticket });
      expect(yield* links.outlinks(uri)).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({ toUri: ticket, source: "body" }),
          expect.objectContaining({ toUri: key, source: "manual" }),
        ]),
      );
      yield* links.addManual({ fromUri: key, toUri: uri });
      yield* scratch.editSnippet({ action: "delete", id });
      expect(yield* links.outlinks(uri)).toEqual([]);
      expect(yield* links.backlinks(uri)).toEqual([]);
      expect((yield* registry.resolve(uri, true, {})).exists).toBe(false);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "returns directional graph neighborhoods, depth-two co-references and safe BWS metadata",
  () =>
    Effect.gen(function* () {
      const links = yield* Links.ReferenceLinks;
      const registry = yield* Registry.ReferenceRegistry;
      yield* addThread("t", "Billing changes");
      const note = "BILLING_KEY (use `bws://BILLING_KEY` with provider `bws` in bws_http_request)";
      const text = `Review @[Key](${key}) and @[Intake](${ticket})`;
      yield* saveMessage({
        threadId: "t",
        id: "message",
        text: `${note} ${text}`,
      });
      yield* links.drain();
      const message = formatMessageUri("t", "message");
      const one = yield* registry.graph(key, 1, { canReadBws: true });
      expect(one.nodes.map(({ uri }) => uri)).toEqual([key, message]);
      expect(one.nodes[1]?.summary).toBe(text);
      expect(one.backlinks[0]?.excerpt?.before).toBe("Review ");
      expect((yield* registry.resolve(message, true, {})).body).toBe(text);
      expect(yield* registry.search({ q: "message:review", threadId: "t" }, {})).toMatchObject([
        { uri: message, title: text },
      ]);
      expect(yield* registry.search({ q: "message:bws_http_request", threadId: "t" }, {})).toEqual(
        [],
      );
      const two = yield* registry.graph("alma://bws/BILLING_KEY", 2, { canReadBws: true });
      expect(two.nodes.map(({ uri }) => uri)).toEqual([key, message, ticket]);
      expect(two.edges.map(({ fromUri, toUri }) => [fromUri, toUri])).toEqual([
        [message, key],
        [message, ticket],
      ]);
      expect(yield* registry.resolve(key, true, { canReadBws: true })).toEqual({
        uri: key,
        kind: "bws",
        exists: true,
        title: "BILLING_KEY",
        summary: "Billing integration",
      });
      expect((yield* registry.resolve(key, true, {})).summary).toBe("");
      expect(yield* registry.search({ q: "bws:billing" }, {})).toEqual([]);
      expect(yield* registry.search({ q: "密钥：billing" }, { canReadBws: true })).toMatchObject([
        { uri: key, title: "BILLING_KEY", subtitle: "Billing integration", backlinkCount: 1 },
      ]);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect("expires and purges uncited Scratch at 30 minutes and preserves cited history", () =>
  Effect.gen(function* () {
    const scratch = yield* Scratch.ScratchReferences;
    const links = yield* Links.ReferenceLinks;
    const registry = yield* Registry.ReferenceRegistry;
    yield* addThread("t");
    const cited = yield* scratch.capture({
      threadId: "t",
      label: "Decisions",
      content: "Keep this historical text.",
    });
    const uncited = yield* scratch.capture({ threadId: "t", content: "Expire this." });
    expect(Date.parse(cited.expiresAt) - Date.parse(cited.createdAt)).toBe(30 * 60_000);
    yield* saveMessage({
      threadId: "t",
      id: "cited",
      text: formatReferenceToken(cited.label, cited.uri),
    });
    yield* links.drain();
    expect((yield* scratch.get(cited.id))?.isCited).toBe(true);
    expect((yield* scratch.get(uncited.id))?.isCited).toBe(false);
    yield* TestClock.adjust("27 minutes");
    expect((yield* scratch.get(uncited.id))?.status).toBe("active");
    yield* TestClock.adjust(1);
    expect((yield* scratch.get(uncited.id))?.status).toBe("expiring_soon");
    yield* TestClock.adjust("3 minutes");
    yield* scratch.sweep();
    expect(yield* scratch.list("t")).toMatchObject([{ id: cited.id, isCited: true }]);
    expect(yield* scratch.get(uncited.id)).toBeNull();
    expect(yield* scratch.get(cited.id)).toMatchObject({ status: "expired", isCited: true });
    expect((yield* registry.resolve(cited.uri, true, {})).body).toBe(cited.content);
    expect((yield* registry.resolve(uncited.uri, true, {})).exists).toBe(false);
    yield* saveMessage({
      threadId: "t",
      id: "cited",
      eventId: "remove-citation",
      text: "Reference removed",
    });
    yield* links.drain();
    yield* scratch.sweep();
    expect(yield* scratch.get(cited.id)).toBeNull();
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "promotes Scratch exactly once and leaves it available to retry if no seed slot is free",
  () =>
    Effect.gen(function* () {
      const scratch = yield* Scratch.ScratchReferences;
      const crystals = yield* Crystals.CrystalService;
      const registry = yield* Registry.ReferenceRegistry;
      yield* addThread("t");
      const passage = yield* scratch.capture({
        threadId: "t",
        label: "Passage",
        content: "A kept passage.",
      });
      const a = yield* scratch.promote(passage.id, { target: "snippet" });
      expect(a.uri).toMatch(/^pipeline:\/\/snippet\//);
      expect(yield* scratch.promote(passage.id, { target: "snippet" })).toEqual(a);
      expect((yield* registry.resolve(a.uri, true, {})).body).toBe(passage.content);
      const seed = yield* scratch.capture({ label: "A seed", content: "Notes from the tray." });
      const slots = yield* Effect.forEach(["Alpha", "Beta", "Gamma"], (name) =>
        crystals.createSeed(name),
      );
      expect(yield* Effect.flip(scratch.promote(seed.id, { target: "seed" }))).toMatchObject({
        code: "slots_full",
      });
      expect((yield* scratch.get(seed.id))?.promotedUri).toBeNull();
      yield* crystals.act({ action: "setSlot", id: slots[0]!.id, slot: null });
      const promoted = yield* scratch.promote(seed.id, { target: "seed" });
      expect(promoted.uri).toMatch(/^pipeline:\/\/crystal\//);
      yield* TestClock.adjust("31 minutes");
      yield* scratch.sweep();
      expect(yield* scratch.list("t")).toHaveLength(2);
      expect((yield* registry.resolve(seed.uri, true, {})).body).toBe(seed.content);
      yield* scratch.remove(passage.id);
      yield* scratch.remove(seed.id);
      expect(yield* scratch.list("t")).toEqual([]);
      expect((yield* registry.resolve(a.uri, true, {})).body).toBe(passage.content);
      const created = (yield* crystals.overview()).slots.find(({ name }) => name === "A seed");
      expect(created).toBeDefined();
      expect((yield* crystals.detail(created!.id)).materials[0]?.ref).toEqual({
        kind: "note",
        text: seed.content,
      });
      expect((yield* registry.resolve(promoted.uri, false, {})).exists).toBe(false);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect("promotes a scratch reference before a thread exists and indexes its snippet body", () =>
  Effect.gen(function* () {
    const scratch = yield* Scratch.ScratchReferences;
    const links = yield* Links.ReferenceLinks;
    const registry = yield* Registry.ReferenceRegistry;
    const item = yield* scratch.capture({ content: "Before the first send", sourceUri: ticket });

    const { uri } = yield* scratch.promote(item.id, { target: "snippet" });
    const snippet = yield* registry.resolve(uri, true, {});
    expect(snippet).toMatchObject({
      kind: "snippet",
      exists: true,
      body: `${item.content}\n\n@[Source](${ticket})`,
    });
    expect(snippet).not.toHaveProperty("threadId");
    expect(yield* links.outlinks(uri)).toMatchObject([
      { toUri: ticket, source: "body", threadId: null },
    ]);
    expect((yield* scratch.get(item.id))?.promotedUri).toBe(uri);
  }).pipe(Effect.provide(layerKnowledgeTest)),
);

it.effect(
  "builds bounded current and earlier cards using persisted thread messages and never trusts a BWS label",
  () =>
    Effect.gen(function* () {
      const scratch = yield* Scratch.ScratchReferences;
      const context = yield* TurnReferences;
      yield* addThread("t");
      expect(
        yield* buildReferencedObjectsContext({
          currentMessageText: "plain",
          priorMessages: ["no ref"],
          scope: {},
        }),
      ).toBe("");
      const { id } = yield* scratch.editSnippet({
        action: "save",
        threadId: "t",
        title: "Long proof",
        text: "Long material ".repeat(500),
      });
      const snip = formatReferenceUri("snippet", id);
      yield* saveMessage({
        threadId: "t",
        id: "older",
        role: "assistant",
        text: `@[Intake](${ticket}) and @[Duplicate](${snip})`,
      });
      yield* TestClock.adjust(1);
      const current = yield* saveMessage({
        threadId: "t",
        id: "current",
        text: `@[unsafe label](${key}) and @[Proof](${snip})`,
      });
      const block = yield* context.forTurn({
        threadId: "t",
        messageId: current.id,
        createdAt: DateTime.formatIso(current.createdAt),
        text: current.text,
        scope: { canReadBws: true },
      });
      expect(block).toContain("<referenced_objects>");
      expect(block).toContain("Referenced in this turn");
      expect(block).toContain("Referenced earlier in this thread");
      expect(block).toContain("BILLING_KEY");
      expect(block).toContain("Billing integration");
      expect(block).not.toContain("unsafe label");
      expect(block.split(snip)).toHaveLength(2);
      expect(
        block
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .map((line) => line.length),
      ).toEqual([expect.any(Number), 600, expect.any(Number)]);
      expect(
        block
          .split("\n")
          .filter((line) => line.startsWith("- "))
          .every((line) => line.length <= 600),
      ).toBe(true);
      expect(block.endsWith("</referenced_objects>")).toBe(true);
    }).pipe(Effect.provide(layerKnowledgeTest)),
);
