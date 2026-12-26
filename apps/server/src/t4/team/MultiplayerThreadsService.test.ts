import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { COMPANY_MEMBER_SCOPES } from "@t3tools/contracts/auth";
import { AuthSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import migration005 from "../../persistence/T4Migrations/005_TeamMesh.ts";
import { makeCompanyMemberFence } from "../companyMemberFence.ts";
import * as MultiplayerThreadsService from "./MultiplayerThreadsService.ts";

const makeTestLayer = () => {
  const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(migration005).pipe(Layer.provideMerge(sqlite));
  return MultiplayerThreadsService.layer.pipe(
    Layer.provideMerge(migrated),
    Layer.provideMerge(NodeCrypto.layer),
  );
};

const aliceSession = {
  sessionId: AuthSessionId.make("sess-alice"),
  subject: "member:alice",
  clientLabel: "Alice",
  method: "browser-session-cookie" as const,
  scopes: COMPANY_MEMBER_SCOPES,
};

const bobSession = {
  sessionId: AuthSessionId.make("sess-bob"),
  subject: "member:bob",
  clientLabel: "Bob",
  method: "browser-session-cookie" as const,
  scopes: COMPANY_MEMBER_SCOPES,
};

const THREAD_ID = ThreadId.make("thread-mp-1");

describe("MultiplayerThreadsService", () => {
  it.effect(
    "gates co-prompting through companyMemberFence when sharing changes from private to shared/team",
    () =>
      Effect.gen(function* () {
        const mp = yield* MultiplayerThreadsService.MultiplayerThreadsService;
        const fakeShell = () =>
          Effect.succeed({
            memberId: "alice",
          } as never);
        const bobFence = makeCompanyMemberFence(bobSession, fakeShell, mp.canMemberCollaborate);

        // Private by default: Bob cannot change Alice's thread.
        const initialDenied = yield* Effect.flip(bobFence.assertMayChange([THREAD_ID]));
        expect(initialDenied._tag).toBe("EnvironmentAuthorizationError");

        // Sending thread to Bob auto-grants collaborator access and adds to Bob's inbox.
        const inboxItem = yield* mp.sendToTeammate(
          aliceSession,
          {
            threadId: THREAD_ID,
            toMemberId: "bob",
            note: "Can you check the auth middleware?",
          },
          "Fix OAuth callback",
        );
        expect(inboxItem.toMemberId).toBe("bob");
        expect(inboxItem.fromName).toBe("Alice");

        // Bob can now co-prompt Alice's thread!
        yield* bobFence.assertMayChange([THREAD_ID]);

        const bobInbox = yield* mp.listInbox(bobSession);
        expect(bobInbox).toHaveLength(1);
        expect(bobInbox[0]?.threadTitle).toBe("Fix OAuth callback");

        const resolved = yield* mp.resolveInboxItem(bobSession, inboxItem.id);
        expect(resolved).toBe(true);
        expect(yield* mp.listInbox(bobSession)).toHaveLength(0);

        // Team notes stay human-only and ordered.
        const note = yield* mp.addNote(bobSession, {
          threadId: THREAD_ID,
          body: "Looks good — let's ask the agent to add a regression test.",
        });
        expect(note.authorName).toBe("Bob");
        const notes = yield* mp.listNotes(THREAD_ID);
        expect(notes).toHaveLength(1);

        // Presence tracks multiple viewers on the same thread and cleans up on leave.
        yield* mp.updatePresence(aliceSession, { threadId: THREAD_ID, typing: false });
        yield* mp.updatePresence(bobSession, { threadId: THREAD_ID, typing: true });
        const snap = yield* mp.snapshotPresence;
        expect(snap.byThread[THREAD_ID]).toHaveLength(2);
        expect(snap.byThread[THREAD_ID]?.find((v) => v.memberId === "bob")?.typing).toBe(true);

        yield* mp.removePresence(bobSession.sessionId);
        const afterLeave = yield* mp.snapshotPresence;
        expect(afterLeave.byThread[THREAD_ID]).toHaveLength(1);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
