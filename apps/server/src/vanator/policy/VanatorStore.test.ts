import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as VanatorStore from "./VanatorStore.ts";

const testLayer = Layer.merge(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  Digest.layerWebCrypto,
);

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const PROVIDER_ID = ProviderInstanceId.make("provider-opencode");

describe("VanatorStore", () => {
  it.effect("defaults thread level to read and persists level, policy, and consent", () =>
    Effect.gen(function* () {
      const store = yield* VanatorStore.make;

      expect(yield* store.getLevel(THREAD_A)).toBe("read");
      expect(yield* store.getPolicy).toEqual({
        allowlist: [],
        sensitiveApps: [],
        sensitiveOrigins: [],
      });
      expect(yield* store.hasConsent(THREAD_A, "screenshots")).toBe(false);

      yield* store.setLevel(THREAD_A, "write");
      expect(yield* store.getLevel(THREAD_A)).toBe("write");
      expect(yield* store.getLevel(THREAD_B)).toBe("read");

      yield* store.setAllowlist(["notepad", "code"]);
      yield* store.setSensitiveApps(["1password"]);
      yield* store.setSensitiveOrigins(["bank.example.com", "mail.internal"]);
      expect(yield* store.getPolicy).toEqual({
        allowlist: ["notepad", "code"],
        sensitiveApps: ["1password"],
        sensitiveOrigins: ["bank.example.com", "mail.internal"],
      });

      yield* store.grantConsent(THREAD_A, "screenshots");
      expect(yield* store.hasConsent(THREAD_A, "screenshots")).toBe(true);
      expect(yield* store.hasConsent(THREAD_B, "screenshots")).toBe(false);

      yield* store.revokeConsent(THREAD_A, "screenshots");
      expect(yield* store.hasConsent(THREAD_A, "screenshots")).toBe(false);

      yield* store.grantConsent(THREAD_A, "screenshots");
      expect(yield* store.hasConsent(THREAD_A, "screenshots")).toBe(true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("chains hashes across appended actions, verifies cleanly, and stores no raw args", () =>
    Effect.gen(function* () {
      const store = yield* VanatorStore.make;
      const sql = yield* SqlClient.SqlClient;
      const secretText = "super-secret-password-value-42";

      const first = yield* store.appendAction({
        threadId: THREAD_A,
        providerInstanceId: PROVIDER_ID,
        tool: "Type",
        mode: null,
        riskClass: "act",
        args: { b: 2, text: secretText, a: 1 },
        targetProcess: "notepad",
        decision: "ask",
        floorRule: "password_field",
        approver: "user",
        outcome: "approved",
      });
      const second = yield* store.appendAction({
        threadId: THREAD_A,
        providerInstanceId: PROVIDER_ID,
        tool: "Type",
        mode: null,
        riskClass: "act",
        // Same logical args in different key order must produce the exact same canonical digest.
        args: { a: 1, b: 2, text: secretText },
        targetProcess: "notepad",
        decision: "ask",
        floorRule: null,
        approver: "user",
        outcome: "declined",
      });

      expect(first.prevHash).toBe("genesis");
      expect(second.prevHash).toBe(first.rowHash);
      expect(second.argsDigest).toBe(first.argsDigest);
      expect(yield* store.verifyChain).toEqual(Option.none());

      // Ensure raw argument text never appears anywhere in desktop_actions.
      const rows = yield* sql<Record<string, unknown>>`SELECT * FROM desktop_actions`;
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === "string") {
            expect(value).not.toContain(secretText);
          }
        }
      }
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("rejects raw UPDATE and DELETE via triggers and detects hash tampering", () =>
    Effect.gen(function* () {
      const store = yield* VanatorStore.make;
      const sql = yield* SqlClient.SqlClient;

      const row1 = yield* store.appendAction({
        threadId: THREAD_A,
        tool: "Snapshot",
        riskClass: "observe",
        args: { use_vision: false },
        decision: "allow",
        approver: "policy",
        outcome: "allowed",
      });
      const row2 = yield* store.appendAction({
        threadId: THREAD_A,
        tool: "Click",
        riskClass: "act",
        args: { loc: [10, 20] },
        targetProcess: "notepad",
        decision: "ask",
        approver: "user",
        outcome: "approved",
      });

      const updateError = yield* sql`
        UPDATE desktop_actions SET outcome = 'declined' WHERE id = ${row1.id}
      `.pipe(Effect.flip);
      expect(String(updateError.reason.cause)).toContain("desktop_actions is append-only");

      const deleteError = yield* sql`
        DELETE FROM desktop_actions WHERE id = ${row2.id}
      `.pipe(Effect.flip);
      expect(String(deleteError.reason.cause)).toContain("desktop_actions is append-only");

      expect(yield* store.verifyChain).toEqual(Option.none());

      // Drop trigger, tamper with row 2's outcome, recreate trigger, and verify verifyChain catches row 2.
      yield* sql`DROP TRIGGER desktop_actions_no_update`;
      yield* sql`UPDATE desktop_actions SET outcome = 'declined' WHERE id = ${row2.id}`;
      yield* sql`
        CREATE TRIGGER desktop_actions_no_update
          BEFORE UPDATE ON desktop_actions
        BEGIN
          SELECT RAISE(ABORT, 'desktop_actions is append-only');
        END
      `;

      expect(yield* store.verifyChain).toEqual(Option.some(row2.id));
    }).pipe(Effect.provide(testLayer)),
  );
});
