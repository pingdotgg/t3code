import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { feedbackUsername } from "./FeedbackUsername.ts";

it.effect(
  "attributes feedback only to the matched Clerk account and never returns an address",
  () =>
    Effect.gen(function* () {
      using directory = vi.spyOn(globalThis, "fetch");
      const lookup = feedbackUsername(
        Redacted.make("sk_test_fixture"),
        "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA",
      );
      const user = (username: string | null, status = "verified", id = "user_alice") =>
        Response.json({
          object: "user",
          id,
          username,
          primary_email_address_id: "primary",
          email_addresses: [
            {
              id: "secondary",
              email_address: "other@example.org",
              verification: { status: "verified" },
              linked_to: [],
            },
            {
              id: "primary",
              email_address: "alice.w@example.org",
              verification: { status },
              linked_to: [],
            },
          ],
        });
      expect(yield* lookup("ci:smoke")).toBeNull();
      expect(directory).not.toHaveBeenCalled();
      directory.mockResolvedValueOnce(user("alice"));
      expect(yield* lookup("user_alice")).toBe("alice");
      directory.mockResolvedValueOnce(user(null));
      expect(yield* lookup("user_alice")).toBe("alice.w");
      directory.mockResolvedValueOnce(user("other@example.org", "unverified"));
      expect(yield* lookup("user_alice")).toBeNull();
      directory.mockResolvedValueOnce(user("bob", "verified", "user_bob"));
      expect(yield* lookup("user_alice")).toBeNull();
    }),
);
