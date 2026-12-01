import { assert, it } from "@effect/vitest";
import {
  AuthAdministrativeClientScopes,
  AuthDiagnosticsReadScope,
  AuthKinChatScope,
  AuthKinTasksScope,
  AuthSessionId,
  CLIENT_GUARDED_RPC_SCOPES,
  KIN_RPC_AGGREGATES,
  KinChatError,
  KinOrgId,
  KinRpcs,
  kinRpcAccess,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import { authorizeRpc } from "../auth/RpcAuthorization.ts";
import { layerKinAuthTest, pairSession } from "./auth/ProofKeySessions.testkit.ts";
import { KinIdentity, KinIdentityConfig } from "./chat/KinIdentity.ts";
import * as Repository from "./chat/KinChatRepository.ts";
import type { Services } from "./KinServer.ts";
import { KIN_READ_RPCS } from "./readRpcs.ts";
import { admits, decodeKinAfterAccess, forPerson } from "./rpcHandlers.ts";
import { countryFirstMessage } from "./work/companyProfile.ts";

it.effect("decodes mail rule limits only from 1 through 1000", () =>
  Effect.sync(() => {
    const method = KinRpcs.find((rpc) => rpc._tag === "kin.mailRules.setLimit");
    assert.isDefined(method);
    // The socket decodes Kin payloads with the JSON codec, after the access check.
    const decode = Schema.decodeUnknownExit(
      Schema.toCodecJson(method!.payloadSchema as Schema.Codec<unknown, unknown>),
    );
    const accepts = (payload: unknown) => decode(payload)._tag === "Success";
    const input = { orgId, ruleId: "juniper-invoices" };
    for (const monthlyCap of [1, 1000]) assert.isTrue(accepts({ ...input, monthlyCap }));
    for (const monthlyCap of [0, 1001, 1.5, "5", -1, Number.MAX_SAFE_INTEGER, "Infinity", null])
      assert.isFalse(accepts({ ...input, monthlyCap }), String(monthlyCap));
  }),
);

const orgId = KinOrgId.make("kin-default");
const session = (person: string): AuthenticatedSession => ({
  sessionId: AuthSessionId.make(person),
  subject: person,
  method: "browser-session-cookie",
  scopes: person === "kin-default-owner" ? AuthAdministrativeClientScopes : [AuthKinChatScope],
});

// What a member reaches: their own chats and one with any teammate, Work shared with them and what needs them in it, their
// phone and their GitHub login, and the Clients, Docs and Money reads, where the service shows
// them only their places.
const MEMBER = [
  "kin.access.me",
  // Whether this phone app is new enough: never refused, or an old phone couldn't learn it must update.
  "kin.app.requirement",
  "kin.asks.get",
  // Their own briefs; the service shows and changes only the ones they receive.
  "kin.briefs.list",
  "kin.briefs.save",
  "kin.chat.history",
  "kin.chat.members",
  "kin.chat.pin",
  "kin.chat.pins",
  "kin.chat.subscribe",
  "kin.chat.unpin",
  "kin.chat.working",
  "kin.chats.clear",
  "kin.chats.createDirect",
  "kin.chats.mute",
  "kin.chats.pin",
  "kin.chats.subscribe",
  "kin.chats.withPerson",
  // Their own mailbox only: `KinConnections.mine*` finds the caller's own row and no one
  // else's (`MailEndToEnd.test.ts` pins that the owner level can't reach it either).
  "kin.connections.mine",
  "kin.connections.mineCalendar",
  "kin.connections.mineRemove",
  "kin.connections.mineSignInFinish",
  "kin.connections.mineSignInStart",
  // A delete or its undo: `Docs.deleteByHand` allows exactly whom a hand edit allows, and
  // never an agent's character or What we sell; the docs test pins who is refused.
  "kin.docs.delete",
  "kin.docs.diff",
  // A hand edit: `Docs.editSectionByHand` refuses all but the owner level and the doc's project
  // lead, and keeps playbooks and What we sell to the owner level.
  "kin.docs.editSection",
  "kin.docs.get",
  "kin.docs.history",
  "kin.docs.list",
  // `setReaders` checks the draft's writer and the owner level against stored rows.
  "kin.docs.readers",
  // A teammate's own draft card: `sendUp` checks the card, the chat and the doc from stored rows.
  "kin.docs.sendUp",
  "kin.docs.subscribe",
  // Files: the gate lets a person through, and `KinFiles` decides every item from stored rows:
  // what their folders' audiences don't give them reads as not found (`files/KinFiles.test.ts`).
  "kin.files.activity",
  "kin.files.chips",
  "kin.files.copy",
  "kin.files.get",
  "kin.files.list",
  "kin.files.makeFolder",
  "kin.files.move",
  "kin.files.reach",
  "kin.files.rename",
  "kin.files.restore",
  "kin.files.search",
  "kin.files.subscribe",
  "kin.files.trash",
  "kin.files.undo",
  "kin.files.upload",
  "kin.goals.list",
  "kin.leads.list",
  "kin.messages.markRead",
  "kin.messages.react",
  "kin.messages.send",
  "kin.numbers.list",
  "kin.numbers.record",
  "kin.numbers.values",
  "kin.open.read",
  "kin.open.subscribe",
  "kin.org.get",
  "kin.orgs.list",
  "kin.people.linkDevice",
  "kin.people.list",
  "kin.people.listDevices",
  "kin.people.profiles",
  "kin.people.revokeDevice",
  "kin.people.setGithubLogin",
  "kin.people.updateProfile",
  // Set aside: the service makes a member's hold their own, seen and lifted by them alone.
  "kin.pulse.aside",
  "kin.pulse.handle",
  "kin.pulse.read",
  "kin.pulse.subscribe",
  // Only their own topics: `KinPushTopics.settledOf` reads the caller's rows and no one else's.
  "kin.push.desktopNotices",
  "kin.push.reconcile",
  "kin.push.registerDevice",
  "kin.push.unregisterDevice",
  "kin.push.watch",
  "kin.refreshes.subscribe",
  "kin.search",
  "kin.tasksKeys.issue",
  "kin.tasksKeys.list",
  "kin.tasksKeys.revoke",
  "kin.triggers.getTimeZone",
  // What Kin keeps watch on: the service shows and acts on only the watches this person may see.
  "kin.watches.again",
  "kin.watches.followUps",
  "kin.watches.list",
  "kin.watches.log",
  "kin.watches.look",
  "kin.watches.stop",
  "kin.watches.stopFollowUp",
  "kin.widgets.act",
  "kin.work.assign",
  "kin.work.comment",
  "kin.work.commentRemove",
  "kin.work.comments",
  // Marketing's reads: `ownerMarketing.ts` shows what they see in Clients and refuses Clients off.
  "kin.work.contactList",
  "kin.work.create",
  // The light CRM's: the gate lets a person through, and `ownerClients.ts` decides the rest.
  "kin.work.createContact",
  // Deals': the gate lets a person through, and `deals.ts` decides the rest (Clients on, `crmSees`).
  "kin.work.createDeal",
  "kin.work.createParty",
  // Both writes of `ownerClients.createParty` and `deals.createIn`, each deciding as alone.
  "kin.work.createPartyWithDeal",
  "kin.work.dates",
  "kin.work.deal",
  "kin.work.dealStages",
  "kin.work.dealStep",
  "kin.work.deals",
  "kin.work.exportContacts",
  "kin.work.get",
  "kin.work.handBack",
  "kin.work.handOver",
  "kin.work.history",
  "kin.work.linkAdd",
  "kin.work.linkRemove",
  "kin.work.list",
  "kin.work.lists",
  "kin.work.logTouch",
  "kin.work.looked",
  "kin.work.marketing",
  "kin.work.money",
  "kin.work.moveDeal",
  "kin.work.nudge",
  "kin.work.parties",
  "kin.work.party",
  "kin.work.project",
  "kin.work.projectPeople",
  "kin.work.projects",
  "kin.work.removeTouch",
  "kin.work.subscribe",
  "kin.work.summary",
  "kin.work.tickStep",
  "kin.work.update",
  "kin.work.updateContact",
  "kin.work.updateDeal",
  "kin.work.updateParty",
];

const accessLayer = KinIdentity.layer.pipe(
  Layer.provide(
    Layer.succeed(KinIdentityConfig, {
      orgName: "Tidewater Freight",
      ownerHandle: "rhea",
      ownerDisplayName: "Rhea",
    }),
  ),
  Layer.provide(Repository.layer),
  Layer.provideMerge(layerKinAuthTest("kin-rpc-access-")),
);
it.layer(accessLayer)("KIN_RPC_ACCESS", (it) => {
  it.effect(
    "lets the owner do everything, a co-owner all but change kinds, a member only their own, read per call",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const identity = yield* KinIdentity;
        yield* pairSession(session("kin-default-owner").sessionId);
        yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access)
          VALUES ('ravi', ${orgId}, 'ravi', 'Ravi', '2026-11-15T00:00:00.000Z', 'co_owner'),
            ('meera', ${orgId}, 'meera', 'Meera', '2026-11-15T00:00:00.000Z', 'member')`;
        yield* sql`INSERT INTO kin_session_bindings (session_id, org_id, person_id, bound_at)
          VALUES ('ravi', ${orgId}, 'ravi', 0), ('meera', ${orgId}, 'meera', 0)`;
        const devSessions = ["reusable-dev-token", "reusable-dev-token-child"].map((subject) => ({
          ...session(subject),
          scopes: AuthAdministrativeClientScopes,
        }));
        for (const dev of devSessions) {
          yield* sql`INSERT INTO kin_auth_paired_sessions (session_id, via, created_at)
            VALUES (${dev.sessionId}, 'reusable-dev-token', 0)`;
          assert.deepStrictEqual(yield* identity.resolve(dev), [identity.owner]);
        }
        // The gate reads only the identity and the database.
        const services = Option.some(
          Context.make(KinIdentity, identity).pipe(
            Context.add(SqlClient.SqlClient, sql),
          ) as unknown as Context.Context<Services>,
        );
        const allowed = (person: string, method: string) =>
          admits(session(person), services, kinRpcAccess(method)).pipe(
            Effect.as(true),
            Effect.catchTags({ EnvironmentAuthorizationError: () => Effect.succeed(false) }),
          );
        const methods = KinRpcs.map((rpc) => rpc._tag).toSorted();
        const table = { owner: [] as string[], coOwner: [] as string[], member: [] as string[] };
        for (const method of methods) {
          if (yield* allowed("kin-default-owner", method)) table.owner.push(method);
          if (yield* allowed("ravi", method)) table.coOwner.push(method);
          if (yield* allowed("meera", method)) table.member.push(method);
        }
        assert.deepStrictEqual(table.owner, methods);
        const daily = "kin.host.cacheDaily";
        assert.include(table.owner, daily);
        assert.notInclude(table.member, daily);
        assert.strictEqual(yield* allowed("stranger", daily), false);
        assert.strictEqual(Reflect.get(CLIENT_GUARDED_RPC_SCOPES, daily), AuthDiagnosticsReadScope);
        for (const scope of [AuthKinTasksScope, AuthKinChatScope]) {
          assert.strictEqual(
            (yield* authorizeRpc([scope], daily, {}).pipe(Effect.exit))._tag,
            "Failure",
          );
        }
        yield* authorizeRpc([AuthDiagnosticsReadScope], daily, {});
        const ownerLevelRows = [
          "kin.memory.readRules",
          "kin.memory.saveRules",
          "kin.work.exportLink",
          "kin.recommendations.list",
          "kin.recommendations.askAgain",
          "kin.host.cacheDaily",
          "kin.refreshes.announce",
          "kin.work.statementApply",
          "kin.work.statementUndo",
          "kin.work.statementSelect",
          "kin.work.statementRows",
        ] as const;
        const unpairedApiSession = {
          ...session("unpaired-api"),
          method: "bearer-access-token" as const,
          scopes: AuthAdministrativeClientScopes,
        };
        for (const method of ownerLevelRows) {
          yield* authorizeRpc(unpairedApiSession.scopes, method, {});
          assert.isTrue(
            yield* Effect.isFailure(admits(unpairedApiSession, services, kinRpcAccess(method))),
            method,
          );
          for (const dev of devSessions) {
            // The paired development credential already reaches the base role gate as the owner.
            // Standing rules still have a separate service-layer provenance check.
            yield* authorizeRpc(dev.scopes, method, {});
            yield* admits(dev, services, "org_owner");
            yield* admits(dev, services, kinRpcAccess(method));
          }
          for (const scopes of [[], [AuthKinTasksScope]]) {
            assert.strictEqual(
              (yield* authorizeRpc(scopes, method, {}).pipe(Effect.exit))._tag,
              "Failure",
              method,
            );
          }
        }
        assert.deepStrictEqual(
          ownerLevelRows.filter(
            (method) =>
              kinRpcAccess(method) !== "owner_level" ||
              !table.coOwner.includes(method) ||
              table.member.includes(method),
          ),
          [],
        );
        assert.deepStrictEqual(
          methods.filter((method) => !table.coOwner.includes(method)),
          ["kin.people.setAccess", "kin.people.setOwnerName"],
        );
        assert.deepStrictEqual(table.member, MEMBER);
        assert.isFalse(
          KIN_READ_RPCS.has("kin.connections.mineCalendar"),
          "Calendar token rotation needs the existing writer transaction.",
        );
        for (const method of [
          "kin.work.undoCreditPayment",
          "kin.work.unapplyCredit",
          "kin.work.draftCreditNote",
        ] as const) {
          assert.strictEqual(kinRpcAccess(method), "owner_level");
          assert.strictEqual(CLIENT_GUARDED_RPC_SCOPES[method], AuthKinChatScope);
        }
        for (const method of [
          "kin.bankSenders.list",
          "kin.bankSenders.add",
          "kin.bankSenders.remove",
          "kin.billSenders.list",
          "kin.billSenders.approve",
          "kin.billSenders.decline",
          "kin.billSenders.remove",
          "kin.billSenders.add",
          "kin.billSenders.readSince",
        ]) {
          assert.include(table.owner, method);
          assert.include(table.coOwner, method);
          assert.notInclude(table.member, method);
          assert.isFalse(yield* allowed("agent:finance", method));
          assert.strictEqual(Reflect.get(CLIENT_GUARDED_RPC_SCOPES, method), AuthKinChatScope);
        }
        for (const method of [
          "kin.mailRules.create",
          "kin.mailRules.pause",
          "kin.mailRules.setLimit",
          "kin.mailRules.resume",
          "kin.mailRules.remove",
          "kin.mailRules.list",
          "kin.mailRules.history",
          "kin.mailRules.preview",
          "kin.mailRules.runNow",
        ] as const) {
          assert.include(table.coOwner, method);
          assert.notInclude(table.member, method);
          assert.strictEqual(kinRpcAccess(method), "owner_level");
          assert.strictEqual(CLIENT_GUARDED_RPC_SCOPES[method], AuthKinChatScope);
        }
        for (const method of ["kin.chat.pins", "kin.chat.pin", "kin.chat.unpin"] as const) {
          assert.strictEqual(kinRpcAccess(method), "person");
          assert.strictEqual(CLIENT_GUARDED_RPC_SCOPES[method], AuthKinChatScope);
        }
        assert.strictEqual(KIN_RPC_AGGREGATES["kin.mailRules.setLimit"], "kin-connections");
        // Files: deleting for good, who may open a folder or a file, and the disk check are the
        // owner level's own; no API key without a person, no tasks key, no teammate reaches them.
        const filesOwnerLevel = [
          "kin.files.emptyTrash",
          "kin.files.setAudience",
          "kin.files.label",
          "kin.files.check",
        ] as const;
        for (const method of filesOwnerLevel) {
          assert.strictEqual(kinRpcAccess(method), "owner_level");
          assert.strictEqual(CLIENT_GUARDED_RPC_SCOPES[method], AuthKinChatScope);
          assert.include(table.owner, method);
          assert.include(table.coOwner, method);
          assert.notInclude(table.member, method);
          assert.isFalse(yield* allowed("stranger", method));
          assert.isFalse(yield* allowed("agent:finance", method));
          assert.isTrue(
            yield* Effect.isFailure(admits(unpairedApiSession, services, kinRpcAccess(method))),
            method,
          );
          for (const scopes of [[], [AuthKinTasksScope]])
            assert.strictEqual(
              (yield* authorizeRpc(scopes, method, {}).pipe(Effect.exit))._tag,
              "Failure",
              method,
            );
        }
        const filesMethods = methods.filter((method) => method.startsWith("kin.files."));
        assert.lengthOf(filesMethods, 19);
        for (const method of filesMethods) {
          assert.strictEqual(Reflect.get(CLIENT_GUARDED_RPC_SCOPES, method), AuthKinChatScope);
          assert.strictEqual(
            KIN_RPC_AGGREGATES[method as keyof typeof KIN_RPC_AGGREGATES],
            "kin-files",
          );
          assert.strictEqual(
            (yield* authorizeRpc([AuthKinTasksScope], method, {}).pipe(Effect.exit))._tag,
            "Failure",
            method,
          );
        }
        assert.deepStrictEqual(
          filesMethods.filter((method) => !filesOwnerLevel.includes(method as never)),
          MEMBER.filter((method) => method.startsWith("kin.files.")),
        );
        // Bills become the company's expenses: the owner level's, never a member's.
        const bills = methods.filter((method) => method.startsWith("kin.bills."));
        assert.lengthOf(bills, 7);
        assert.include(bills, "kin.bills.keepEntered");
        assert.propertyVal(CLIENT_GUARDED_RPC_SCOPES, "kin.bills.keepEntered", AuthKinChatScope);
        assert.deepStrictEqual(
          bills.filter((method) => !table.coOwner.includes(method) || MEMBER.includes(method)),
          [],
        );
        // The phones in use are the owner level's, to decide when to raise the minimum.
        assert.strictEqual(kinRpcAccess("kin.app.requirement"), "person");
        assert.strictEqual(kinRpcAccess("kin.app.builds"), "owner_level");
        assert.include(table.coOwner, "kin.app.builds");
        assert.notInclude(table.member, "kin.app.builds");
        assert.isFalse(yield* allowed("meera", "kin.app.builds"));
        assert.include(table.coOwner, "kin.work.answerCountryCard");
        assert.notInclude(table.member, "kin.work.answerCountryCard");
        // Every method is in the table, so a new one can't slip past the gate unlisted.
        assert.deepStrictEqual(
          methods.filter((method) => kinRpcAccess(method) === undefined),
          [],
        );

        // Kinds are stored data: a demotion holds from the very next call, a promotion likewise.
        yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = 'ravi'`;
        assert.isFalse(yield* allowed("ravi", "kin.work.recordPayment"));
        // Sending a mail with one's own edits is a Confirm: whoever may confirm, as they stand now.
        // Keeping them on the card unsent is for the same people.
        assert.isFalse(yield* allowed("ravi", "kin.connections.sendEdited"));
        assert.isFalse(yield* allowed("ravi", "kin.connections.saveEdited"));
        // Moving a mailbox into or out of the company's is the owner level's, as they stand now.
        assert.isFalse(yield* allowed("ravi", "kin.connections.moveMailbox"));
        yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = 'meera'`;
        assert.isTrue(yield* allowed("meera", "kin.work.recordPayment"));
        assert.isTrue(yield* allowed("meera", "kin.connections.sendEdited"));
        assert.isTrue(yield* allowed("meera", "kin.connections.saveEdited"));
        assert.isTrue(yield* allowed("meera", "kin.connections.moveMailbox"));
        // The picture service's key and monthly limit spend the company's money: owner level only.
        for (const method of ["kin.pictures.get", "kin.pictures.set"]) {
          assert.isFalse(yield* allowed("ravi", method));
          assert.isTrue(yield* allowed("meera", method));
        }
        // Someone the org doesn't know is refused, not admitted as a member of nothing.
        assert.isFalse(yield* allowed("stranger", "kin.work.recordPayment"));
        // Team memory is the owner's call: a co-owner (now Meera) may set it, a member never.
        assert.isTrue(yield* allowed("meera", "kin.memory.setTeamMemory"));
        assert.isFalse(yield* allowed("ravi", "kin.memory.setTeamMemory"));
        // Who may not message whom is set by owners and co-owners alone.
        for (const method of ["kin.reach.list", "kin.reach.set"]) {
          assert.isTrue(yield* allowed("meera", method));
          assert.isFalse(yield* allowed("ravi", method));
          assert.isFalse(yield* allowed("stranger", method));
        }
        // Letting Kin set the webhook of an App it didn't make, and Check again, go as Disconnect does.
        for (const method of [
          "kin.github.app.disconnect",
          "kin.github.app.hook.allow",
          "kin.github.app.look",
        ]) {
          assert.isTrue(yield* allowed("kin-default-owner", method));
          assert.isTrue(yield* allowed("meera", method));
          assert.isFalse(yield* allowed("ravi", method));
          assert.isFalse(yield* allowed("stranger", method));
        }

        // Kin's computer: its facts and its four fixed actions are for owners and co-owners alone.
        for (const method of [
          "kin.host.status",
          "kin.host.freeSpace",
          "kin.host.backUpNow",
          "kin.host.retry",
        ]) {
          assert.isTrue(yield* allowed("kin-default-owner", method));
          assert.isTrue(yield* allowed("meera", method));
          assert.isFalse(yield* allowed("ravi", method));
          assert.isFalse(yield* allowed("stranger", method));
        }

        // The country refusal reaches a person with no name in it (an older phone hides names),
        // worded for who may choose the country now; any other refusal is as it was.
        const said = (person: string, message: string) =>
          forPerson(
            session(person),
            services,
          )(new KinChatError({ reason: "invalid_state", message })).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        const named = countryFirstMessage("Jamie McKay");
        assert.deepStrictEqual(
          [
            yield* said("kin-default-owner", named),
            yield* said("meera", named),
            yield* said("ravi", named),
          ],
          [
            "Nothing was saved: choose your company's country first, in Settings, Company details.",
            "Nothing was saved: choose your company's country first, in Settings, Company details.",
            "Nothing was saved: an owner needs to choose the company's country first.",
          ],
        );
        assert.strictEqual(
          yield* said("ravi", "No entry INV-9 in Work."),
          "No entry INV-9 in Work.",
        );
      }),
  );
});

it.effect("a coding agent key reaches no RPC: every method T3 and Kin serve refuses it", () =>
  Effect.gen(function* () {
    const admitted: Array<string> = [];
    for (const method of WsRpcGroup.requests.keys()) {
      // A payload that doesn't decode is refused too: only a clean pass counts as reached.
      const result = yield* Effect.suspend(() =>
        authorizeRpc([AuthKinTasksScope], method, {}),
      ).pipe(Effect.exit);
      if (result._tag === "Success") admitted.push(method);
    }
    const entered = {
      orgId,
      sha256: "a".repeat(64),
      clientRequestId: "fix",
      entered: { vendor: "Harbor Cafe", date: "2026-11-20", amount: "12", currency: "EUR" },
    };
    assert.strictEqual(
      (yield* authorizeRpc([AuthKinTasksScope], "kin.bills.keepEntered", entered).pipe(Effect.exit))
        ._tag,
      "Failure",
    );
    assert.isAbove(WsRpcGroup.requests.size, KinRpcs.length);
    assert.deepStrictEqual(admitted, []);
  }),
);

it("the socket leaves every Kin payload for the gate to decode, and every other as it was", () => {
  const wire = decodeKinAfterAccess(WsRpcGroup);
  const raw: ReadonlyArray<string> = [...wire.requests.values()]
    .filter((rpc) => (rpc.payloadSchema as Schema.Top) === Schema.Unknown)
    .map((rpc) => rpc._tag);
  assert.deepStrictEqual(raw.toSorted(), KinRpcs.map((rpc) => rpc._tag).toSorted());
  for (const [tag, rpc] of wire.requests) {
    const was = WsRpcGroup.requests.get(rpc._tag);
    assert.isDefined(was);
    // The scope check still runs first, on every method.
    assert.deepStrictEqual(rpc.middlewares, was.middlewares);
    if (!raw.includes(tag)) assert.strictEqual(rpc, was);
  }
  assert.strictEqual(wire.requests.size, WsRpcGroup.requests.size);
});
