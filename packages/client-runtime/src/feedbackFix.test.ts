import { afterEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { FEEDBACK_ISSUER, FEEDBACK_ORIGIN } from "@t3tools/contracts/feedbackFix";
import { createFeedbackInbox } from "./feedbackFix.ts";

const request = "76caaf49-1500-4a43-9eb8-63c12b53af7f";
const next = "b9106ce2-8424-464b-8c58-fc88c864b490";
const session = (claims: Record<string, string> = {}) => ({
  accountId: "user_one",
  readClerkToken: () =>
    Effect.succeed(
      "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9." +
        btoa(
          JSON.stringify({
            iss: FEEDBACK_ISSUER,
            aud: "t3-code-relay",
            sub: "user_one",
            ...claims,
          }),
        ).replaceAll("=", "") +
        ".c2ln",
    ),
});

afterEach(() => vi.unstubAllGlobals());

it("never forwards credentials belonging to a different relay, audience or signed-in account", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  for (const claims of [
    { iss: "https://another.example.com" },
    { aud: "a-different-api" },
    { sub: "user_two" },
  ]) {
    const inbox = createFeedbackInbox("web", () => request, session(claims));
    await inbox.refresh();
    expect(inbox.snapshot().error).not.toBeNull();
  }
  expect(fetch).not.toHaveBeenCalled();
});

it("reuses the submission key after a lost response and gives an intentional repeat a new key", async () => {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(String(url)).toBe(FEEDBACK_ORIGIN + "/feedback");
    expect(init.credentials).toBe("omit");
    expect(init.redirect).toBe("error");
    requests.push(JSON.parse(String(init.body)));
    if (requests.length === 1) throw new Error("lost acknowledgement");
    return Response.json([]);
  });
  const uuid = vi.fn().mockReturnValueOnce(request).mockReturnValueOnce(next);
  const inbox = createFeedbackInbox("ios", uuid, session());
  inbox.change(" More contrast ");
  await inbox.submit();
  expect(inbox.snapshot().error).not.toBeNull();
  expect(inbox.snapshot().text).toBe(" More contrast ");
  await inbox.submit();
  expect(inbox.snapshot()).toMatchObject({ error: null, text: "", busy: false });
  inbox.change("More contrast");
  await inbox.submit();
  const expected = { action: "submit", text: "More contrast", id: request, platform: "ios" };
  expect(requests).toEqual([expected, expected, { ...expected, id: next }]);
});
