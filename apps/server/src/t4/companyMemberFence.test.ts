import {
  AuthOrchestrationOperateScope,
  COMPANY_ADMIN_SCOPES,
  COMPANY_MEMBER_SCOPES,
  companyMemberSubject,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { makeCompanyMemberFence } from "./companyMemberFence.ts";

const starters: Record<string, string | undefined> = {
  "thread:sam": "sam",
  "thread:ana": "ana",
  "thread:owner": undefined,
};
const getThreadShell = (id: ThreadId) =>
  Effect.succeed(
    id in starters
      ? ({ id, ...(starters[id] ? { memberId: starters[id] } : {}) } as OrchestrationV2ThreadShell)
      : null,
  );

const session = (subject: string, scopes: ReadonlyArray<AuthEnvironmentScope>) =>
  makeCompanyMemberFence({ subject, clientLabel: "Sam", scopes }, getThreadShell);

const allowed = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

const access = Effect.fn(function* (fence: ReturnType<typeof session>) {
  const thread = (id: string) => allowed(fence.assertMayChange([ThreadId.make(id)]));
  return {
    ownThread: yield* thread("thread:sam"),
    teammatesThread: yield* thread("thread:ana"),
    ownersThread: yield* thread("thread:owner"),
    ownerWork: yield* allowed(fence.assertNotFenced("manage routines")),
  };
});

it.effect("a teammate changes only their own threads and runs nothing as the owner", () =>
  Effect.gen(function* () {
    const member = session(companyMemberSubject("sam"), COMPANY_MEMBER_SCOPES);
    assert.deepEqual(member.author, { memberId: "sam", name: "Sam" });
    assert.deepEqual(yield* access(member), {
      ownThread: true,
      teammatesThread: false,
      ownersThread: false,
      ownerWork: false,
    });
  }),
);

it.effect("an admin teammate and the owner are not fenced, and the owner stays unnamed", () =>
  Effect.gen(function* () {
    const everything = {
      ownThread: true,
      teammatesThread: true,
      ownersThread: true,
      ownerWork: true,
    };
    const admin = session(companyMemberSubject("sam"), COMPANY_ADMIN_SCOPES);
    assert.deepEqual(admin.author, { memberId: "sam", name: "Sam" });
    assert.deepEqual(yield* access(admin), everything);

    const owner = session("desktop-bootstrap", [AuthOrchestrationOperateScope]);
    assert.isUndefined(owner.author);
    assert.deepEqual(yield* access(owner), everything);
  }),
);
