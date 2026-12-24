import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";

import { allowsServiceLink, resolveServiceLinkUser } from "./ServiceLink.ts";

const SECRET = "s".repeat(40);
const settings = { secret: Redacted.make(SECRET), users: ["ada@example.com"] };
const clerk = { secretKey: Redacted.make("sk"), publishableKey: "pk" };
const lookup = async (email: string) => (email === "ada@example.com" ? ["user_ada"] : []);

const resolve = (
  overrides: Partial<{
    token: string;
    method: string;
    pathname: string;
    email: string | undefined;
  }>,
  configured: typeof settings | null = settings,
) =>
  Effect.exit(
    resolveServiceLinkUser(
      configured ?? undefined,
      clerk,
      {
        token: `relaylink_${SECRET}`,
        method: "POST",
        pathname: "/v1/client/environment-links",
        email: "Ada@Example.com",
        ...overrides,
      },
      lookup,
    ),
  ).pipe(
    Effect.map((exit) =>
      Exit.isSuccess(exit)
        ? `user:${exit.value}`
        : Exit.findErrorOption(exit).pipe((found) =>
            found._tag === "Some" ? found.value.reason : "defect",
          ),
    ),
  );

describe("service links", () => {
  it.effect("act for a listed account on the link requests only", () =>
    Effect.gen(function* () {
      expect(yield* resolve({})).toBe("user:user_ada");
      expect(yield* resolve({ pathname: "/v1/client/environment-link-challenges" })).toBe(
        "user:user_ada",
      );
      expect(
        yield* resolve({ method: "DELETE", pathname: "/v1/client/environment-links/env-1" }),
      ).toBe("user:user_ada");
      expect(
        yield* resolve({ method: "GET", pathname: "/v1/client/environment-links/env-1" }),
      ).toBe("user:user_ada");
      expect(allowsServiceLink("GET", "/v1/environments")).toBe(false);
      expect(allowsServiceLink("GET", "/v1/client/environment-links/env-1/tunnel")).toBe(false);
      expect(allowsServiceLink("DELETE", "/v1/client/environment-links/env-1/tunnel")).toBe(false);
    }),
  );

  it.effect("refuse anything else", () =>
    Effect.gen(function* () {
      expect(yield* resolve({}, null)).toBe("not_configured");
      expect(yield* resolve({ token: "relaylink_wrong" })).toBe("wrong_secret");
      expect(yield* resolve({ method: "GET", pathname: "/v1/environments" })).toBe(
        "request_not_allowed",
      );
      expect(yield* resolve({ pathname: "/v1/client/devices" })).toBe("request_not_allowed");
      expect(yield* resolve({ email: "eve@example.com" })).toBe("user_not_allowed");
      expect(yield* resolve({ email: undefined })).toBe("user_not_allowed");
      const unknown = { ...settings, users: ["ada@example.com", "ghost@example.com"] };
      expect(yield* resolve({ email: "ghost@example.com" }, unknown)).toBe("user_not_found");
    }),
  );
});
