import { assert, describe } from "@effect/vitest";
import { AuthKinChatScope, AuthKinTasksScope, AuthSessionId, KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AuthenticatedSession } from "../../auth/EnvironmentAuth.ts";
import type { PersonIdentity } from "../chat/KinIdentity.ts";
import { filesTest, itemOf, meera, orgId, owner, rhea, setup } from "./files.testkit.ts";
import { fileForRequester, fileHeaders, TOO_LARGE, tooLarge } from "./http.ts";

const test = filesTest();

const session = (scopes: AuthenticatedSession["scopes"]): AuthenticatedSession => ({
  sessionId: AuthSessionId.make("requester"),
  subject: "requester",
  method: "browser-session-cookie",
  scopes,
});
const as = (personId: typeof rhea): ReadonlyArray<PersonIdentity> => [
  { _tag: "person", orgId, personId },
];

describe("Files bytes", () => {
  test("go to the requester's own session, as that person stands now, and nobody else", () =>
    Effect.gen(function* () {
      const { files, roleOf, upload } = yield* setup;
      const company = yield* roleOf("company");
      const invoices = yield* roleOf("money.invoices");
      const brief = yield* upload(owner, company, "Brief.txt", "brief");
      const invoice = yield* upload(owner, invoices, "INV-7.txt", "120");
      const chat = session([AuthKinChatScope]);
      const got = (person: typeof rhea, id: string, who = chat) =>
        fileForRequester(files, who, as(person), orgId, id).pipe(
          Effect.map((file) => (file?._tag === "bytes" ? file.name : file?._tag)),
        );
      assert.deepStrictEqual(
        [
          yield* got(meera, brief.id),
          yield* got(meera, invoice.id),
          yield* got(rhea, invoice.id),
          // A coding agent's key holds no chat grant.
          yield* got(rhea, invoice.id, session([AuthKinTasksScope])),
          // A session with no person in the company.
          yield* fileForRequester(files, chat, [], orgId, brief.id),
          yield* fileForRequester(files, chat, as(rhea), KinOrgId.make("elsewhere"), brief.id),
        ],
        ["Brief.txt", undefined, "INV-7.txt", undefined, undefined, undefined],
      );
      // Checked at every fetch: once in Trash, or out of her reach, it no longer comes.
      itemOf(yield* files.label(orgId, owner, brief.id, "owners"));
      assert.isUndefined(yield* got(meera, brief.id));
      itemOf(yield* files.trash(orgId, owner, [brief.id]));
      assert.isUndefined(yield* got(rhea, brief.id));
    }));

  test("always go as a passive download, whatever the file claims to be", () =>
    Effect.sync(() => {
      const headers = fileHeaders("Page.html");
      assert.strictEqual(headers["content-type"], "application/octet-stream");
      assert.match(headers["content-disposition"], /^attachment; filename="Page\.html"/);
      assert.strictEqual(headers["x-content-type-options"], "nosniff");
      assert.match(headers["content-security-policy"], /sandbox/);
      assert.strictEqual(headers["cache-control"], "private, no-store");
    }));

  test("R4. a file too large to keep a copy of tells its reader so in plain text, never its bytes", () =>
    Effect.sync(() => {
      const response = tooLarge();
      assert.strictEqual(response.status, 413);
      assert.strictEqual(response.headers["cache-control"], "no-store");
      assert.strictEqual(response.headers["x-content-type-options"], "nosniff");
      assert.strictEqual(
        response.body._tag === "Uint8Array" ? new TextDecoder().decode(response.body.body) : "",
        TOO_LARGE,
      );
    }));
});
