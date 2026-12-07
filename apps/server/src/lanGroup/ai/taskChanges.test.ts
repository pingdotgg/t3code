import { assert, it } from "@effect/vitest";
import {
  LanGroupError,
  LanGroupId,
  lanGroupJobId,
  LanGroupMemberId,
  type LanGroupEvent,
  type LanGroupMember,
  type LanGroupMessage,
  type LanGroupMessageId,
  type LanGroupTask,
  type LanGroupTaskChange,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { layerBoard } from "../board/layer.ts";
import type { LanGroupJobEvent } from "../ports/LanGroupAi.ts";
import { LanGroupBoard } from "../ports/LanGroupBoard.ts";
import { LanGroupBus } from "../ports/LanGroupBus.ts";
import * as Background from "./background.ts";
import { makeOffers } from "./offers.ts";
import { makeTaskChanges } from "./taskChanges.ts";

const GROUP = LanGroupId.make("group-changes");
const OWNER = LanGroupMemberId.make("member-zhangsan");
const LISI = LanGroupMemberId.make("member-lisi");
const XIAOWANG = LanGroupMemberId.make("member-xiaowang");
const AT = "2026-12-04T01:00:00.000Z";

const member = (id: LanGroupMemberId, name: string, ai: boolean): LanGroupMember => ({
  id,
  name,
  role: id === OWNER ? "owner" : "member",
  client: "desktop",
  online: true,
  joinedAt: AT,
  ai: ai ? { status: "idle" } : null,
});

/** The real board and offers on a fake bus; the AI's machine only records what reaches it. */
function makeWorld() {
  const world = {
    published: [] as Array<{ readonly event: LanGroupEvent; readonly to: string | undefined }>,
    posted: [] as Array<LanGroupMessage>,
    received: [] as Array<LanGroupJobEvent>,
  };
  const bus = Layer.mock(LanGroupBus)({
    getGroup: () =>
      Effect.succeed({
        id: GROUP,
        name: "导出改造小组",
        ownerMemberId: OWNER,
        createdAt: AT,
        groupAi: { projectLabel: null, directCommanders: [] },
      }),
    ownerMemberId: () => Effect.succeed(OWNER),
    listMembers: () =>
      Effect.succeed([
        member(OWNER, "张三", false),
        member(LISI, "李四", true),
        member(XIAOWANG, "小王", false),
      ]),
    publish: (_groupId, event, options) =>
      Effect.sync(() => world.published.push({ event, to: options?.to })),
    postMessage: (_groupId, input) =>
      Effect.sync(() => {
        const message: LanGroupMessage = {
          id: `posted-${world.posted.length + 1}` as LanGroupMessageId,
          seq: world.posted.length + 1,
          author: input.author,
          text: input.text,
          mentions: [],
          replyTo: null,
          card: input.card ?? null,
          createdAt: AT,
          updatedAt: AT,
        };
        world.posted.push(message);
        return message;
      }),
    findMessageByCard: (_groupId, card) =>
      Effect.sync(
        () =>
          world.posted.find((entry) => JSON.stringify(entry.card) === JSON.stringify(card)) ?? null,
      ),
    readAttachment: () => Effect.fail(new LanGroupError({ message: "none", code: "not-found" })),
  });
  const layer = Layer.mergeAll(
    layerBoard.pipe(Layer.provide(bus), Layer.provide(SecureRandom.layerWebCrypto)),
    bus,
    Background.layer,
  ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
  const build = Effect.gen(function* () {
    const offers = yield* makeOffers({
      receive: (_groupId, event) => Effect.sync(() => void world.received.push(event)),
      resumeWaiting: () => Effect.void,
    });
    return { offers, changes: yield* makeTaskChanges(offers), board: yield* LanGroupBoard };
  });
  return { world, layer, build };
}

const as = (memberId: LanGroupMemberId) => ({
  groupId: GROUP,
  memberId,
  isOwner: memberId === OWNER,
});

const newTask = (title: string, assignee: LanGroupTask["assignee"], requestedBy = XIAOWANG) =>
  Effect.flatMap(LanGroupBoard, (board) =>
    board.createTask(GROUP, {
      title,
      details: "",
      acceptanceCriteria: [],
      assignee,
      requestedBy,
      sourceMessageId: null,
    }),
  );

it.effect("withdraws an offer nobody took when its task changes, and offers the new one", () => {
  const { world, layer, build } = makeWorld();
  return Effect.gen(function* () {
    const { offers, changes, board } = yield* build;
    const offered = (to: string) =>
      world.published.flatMap(({ event, to: target }) =>
        event.type === "job.offered" && target === to ? [event.job] : [],
      );
    const withdrawn = () =>
      world.published.flatMap(({ event, to }) =>
        event.type === "job.withdrawn" ? [{ jobId: event.jobId, to }] : [],
      );

    const tests = yield* newTask("补导出测试", { type: "member-ai", memberId: LISI });
    yield* offers.offerReady(GROUP);
    assert.deepStrictEqual(
      offered(LISI).map((job) => job.task.title),
      ["补导出测试"],
    );
    yield* changes.handleCommand(as(XIAOWANG), {
      type: "task.update",
      taskId: tests.id,
      title: "补导出和导入测试",
    });
    assert.deepStrictEqual(withdrawn(), [{ jobId: lanGroupJobId(tests.id, 0), to: LISI }]);
    yield* offers.offerReady(GROUP);
    assert.deepStrictEqual(
      offered(LISI).map((job) => [job.id, job.task.title]),
      [
        [lanGroupJobId(tests.id, 0), "补导出测试"],
        [lanGroupJobId(tests.id, 1), "补导出和导入测试"],
      ],
    );
    // Reconnecting, the machine gets the new round again, never the withdrawn one, and hears
    // again that the old one was withdrawn, in case it was away then.
    yield* offers.resendPending(GROUP, LISI);
    assert.strictEqual(offered(LISI).at(-1)?.id, lanGroupJobId(tests.id, 1));
    assert.strictEqual(offered(LISI).length, 3);
    assert.deepStrictEqual(withdrawn(), [
      { jobId: lanGroupJobId(tests.id, 0), to: LISI },
      { jobId: lanGroupJobId(tests.id, 0), to: LISI },
    ]);
    // What the machine says about the withdrawn job counts no more; a yes for it is refused,
    // so a machine that missed the withdrawal does not start it.
    yield* offers.handleCommand(
      { groupId: GROUP, memberId: LISI },
      { type: "job.report", report: { jobId: lanGroupJobId(tests.id, 0), stage: "started" } },
    );
    assert.strictEqual((yield* board.getTask(GROUP, tests.id)).column, "todo");
    const lateYes = yield* Effect.flip(
      offers.handleCommand(
        { groupId: GROUP, memberId: LISI },
        { type: "job.decide", jobId: lanGroupJobId(tests.id, 0), decision: "accept" },
      ),
    );
    assert.strictEqual(lateYes.code, "conflict");

    // Once the AI takes the round, the task is under way.
    yield* offers.handleCommand(
      { groupId: GROUP, memberId: LISI },
      { type: "job.decide", jobId: lanGroupJobId(tests.id, 1), decision: "accept" },
    );
    const late = yield* Effect.flip(
      changes.handleCommand(as(XIAOWANG), { type: "task.update", taskId: tests.id, title: "x" }),
    );
    assert.strictEqual(late.code, "conflict");

    // The group AI's machine is the owner's, reached through the bus like any other.
    const code = yield* newTask("改导出代码", { type: "group-ai" });
    yield* offers.offerReady(GROUP);
    assert.isTrue(
      world.received.some((event) => event.type === "job.offered" && event.job.taskId === code.id),
    );
    yield* changes.handleCommand(as(OWNER), { type: "task.delete", taskId: code.id });
    assert.deepStrictEqual(withdrawn().at(-1), { jobId: lanGroupJobId(code.id, 0), to: OWNER });
    assert.isNotNull((yield* board.getTask(GROUP, code.id)).archivedAt);
    const offersBefore = world.received.length;
    yield* offers.offerReady(GROUP);
    assert.strictEqual(world.received.length, offersBefore);
  }).pipe(Effect.provide(layer));
});

/** A running group AI job, and a task 小王 asked 李四's AI for that it may propose changes to. */
const proposing = (build: ReturnType<typeof makeWorld>["build"]) =>
  Effect.gen(function* () {
    const { offers, changes, board } = yield* build;
    const parent = yield* newTask("改导出代码", { type: "group-ai" }, OWNER);
    yield* offers.offerReady(GROUP);
    const parentJobId = lanGroupJobId(parent.id, 0);
    yield* offers.handleCommand(
      { groupId: GROUP, memberId: OWNER },
      { type: "job.report", report: { jobId: parentJobId, stage: "started" } },
    );
    const target = yield* newTask("补导出测试", { type: "member-ai", memberId: LISI });
    const propose = (callId: string, change: LanGroupTaskChange, reason = "导入也要测") =>
      changes.handleCommand(as(OWNER), {
        type: "task-change.propose",
        parentJobId,
        callId,
        taskId: target.id,
        change,
        reason,
      });
    const answer = (
      memberId: LanGroupMemberId,
      proposalId: string,
      decision: "approve" | "decline",
      reason?: string,
    ) =>
      changes.handleCommand(as(memberId), {
        type: "task-change.answer",
        proposalId: proposalId as never,
        decision,
        ...(reason === undefined ? {} : { reason }),
      });
    return { offers, changes, board, parent, parentJobId, target, propose, answer };
  });

const toTheAi = (world: ReturnType<typeof makeWorld>["world"]) =>
  world.published.flatMap(({ event, to }) =>
    event.type === "job.message" ? [{ to, message: event.message }] : [],
  );

it.effect("makes a change a decider agrees to as them, and tells the AI that proposed it", () => {
  const { world, layer, build } = makeWorld();
  return Effect.gen(function* () {
    const { changes, board, parentJobId, target, propose, answer } = yield* proposing(build);
    const change = {
      kind: "update" as const,
      fields: { title: "补导出和导入测试", acceptanceCriteria: ["四组测试都通过"] },
    };
    const { proposalId } = yield* propose("c1", change);
    // The same tool call again files nothing new.
    assert.strictEqual((yield* propose("c1", change)).proposalId, proposalId);
    const cards = world.posted.filter((entry) => entry.card?.type === "task-change");
    assert.strictEqual(cards.length, 1);
    assert.deepStrictEqual(cards[0]?.author, { type: "group-ai" });
    const [pending] = yield* changes.list(GROUP);
    assert.strictEqual(pending?.status, "pending");
    assert.deepStrictEqual(pending?.deciders, [XIAOWANG, OWNER]);
    assert.strictEqual(pending?.before.title, "补导出测试");
    assert.isTrue(
      world.published.some(
        ({ event }) => event.type === "task-change.upserted" && event.proposal.id === proposalId,
      ),
    );

    // 李四 neither asked for the task nor owns the group.
    assert.strictEqual(
      (yield* Effect.flip(answer(LISI, proposalId!, "approve"))).code,
      "forbidden",
    );
    yield* answer(XIAOWANG, proposalId!, "approve");
    const changed = yield* board.getTask(GROUP, target.id);
    assert.strictEqual(changed.title, "补导出和导入测试");
    assert.deepStrictEqual(changed.acceptanceCriteria, ["四组测试都通过"]);
    const [approved] = yield* changes.list(GROUP);
    assert.strictEqual(approved?.status, "approved");
    assert.strictEqual(approved?.resolvedBy, XIAOWANG);
    const [note] = toTheAi(world);
    assert.strictEqual(note?.to, OWNER);
    assert.strictEqual(note?.message.jobId, parentJobId);
    assert.deepStrictEqual(note?.message.from, { memberId: XIAOWANG, name: "小王" });
    assert.include(note?.message.text, "Agreed to your change");
    assert.strictEqual(
      (yield* Effect.flip(answer(OWNER, proposalId!, "approve"))).code,
      "conflict",
    );
  }).pipe(Effect.provide(layer));
});

it.effect("makes nothing on a decline or once the task started, and caps proposals per job", () => {
  const { world, layer, build } = makeWorld();
  return Effect.gen(function* () {
    const { offers, changes, board, target, propose, answer } = yield* proposing(build);
    const declined = yield* propose("c1", { kind: "delete" }, "重复了");
    yield* answer(OWNER, declined.proposalId!, "decline", "还要用");
    assert.isNull((yield* board.getTask(GROUP, target.id)).archivedAt ?? null);
    const afterDecline = (yield* changes.list(GROUP)).find(
      (entry) => entry.id === declined.proposalId,
    );
    assert.strictEqual(afterDecline?.status, "declined");
    assert.strictEqual(afterDecline?.declineReason, "还要用");
    assert.include(toTheAi(world).at(-1)?.message.text, "Declined deleting the task");
    assert.include(toTheAi(world).at(-1)?.message.text, "还要用");

    const retitle = { kind: "update" as const, fields: { title: "补导入测试" } };
    const stale = yield* propose("c2", retitle);
    // 李四's AI takes the task before anyone agrees.
    yield* offers.offerReady(GROUP);
    yield* offers.handleCommand(
      { groupId: GROUP, memberId: LISI },
      { type: "job.decide", jobId: lanGroupJobId(target.id, 0), decision: "accept" },
    );
    yield* answer(XIAOWANG, stale.proposalId!, "approve");
    assert.strictEqual((yield* board.getTask(GROUP, target.id)).title, "补导出测试");
    const afterStale = (yield* changes.list(GROUP)).find((entry) => entry.id === stale.proposalId);
    assert.strictEqual(afterStale?.status, "stale");
    assert.include(afterStale?.staleReason ?? "", "has started");
    assert.include(toTheAi(world).at(-1)?.message.text, "could not be made");

    for (const callId of ["c3", "c4", "c5"]) yield* propose(callId, retitle);
    const sixth = yield* Effect.flip(propose("c6", retitle));
    assert.strictEqual(sixth.code, "conflict");
    assert.include(sixth.message, "at most 5");
    assert.strictEqual(
      world.posted.filter((entry) => entry.card?.type === "task-change").length,
      5,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("does not undo a person's later edit when someone agrees to an older proposal", () => {
  const { layer, build } = makeWorld();
  return Effect.gen(function* () {
    const { offers, changes, board, target, propose, answer } = yield* proposing(build);
    const retitle = yield* propose("c1", { kind: "update", fields: { title: "补导入测试" } });
    // Meanwhile 小王, who asked for it, renames it himself.
    yield* offers.changeTask({ groupId: GROUP, memberId: XIAOWANG, isOwner: false }, target.id, {
      kind: "update",
      fields: { title: "补导出和导入测试" },
    });
    yield* answer(OWNER, retitle.proposalId!, "approve");
    assert.strictEqual((yield* board.getTask(GROUP, target.id)).title, "补导出和导入测试");
    const settled = (yield* changes.list(GROUP)).find((entry) => entry.id === retitle.proposalId);
    assert.strictEqual(settled?.status, "stale");
    assert.include(settled?.staleReason ?? "", 'It now reads: title "补导出和导入测试"');
  }).pipe(Effect.provide(layer));
});

it.effect("takes proposals only from a job that is running", () => {
  const { layer, build } = makeWorld();
  return Effect.gen(function* () {
    const { offers, parentJobId, propose } = yield* proposing(build);
    yield* offers.handleCommand(
      { groupId: GROUP, memberId: OWNER },
      { type: "job.report", report: { jobId: parentJobId, stage: "awaiting-review" } },
    );
    const refused = yield* Effect.flip(propose("c1", { kind: "delete" }));
    assert.strictEqual(refused.code, "conflict");
    assert.include(refused.message, "running");
  }).pipe(Effect.provide(layer));
});
