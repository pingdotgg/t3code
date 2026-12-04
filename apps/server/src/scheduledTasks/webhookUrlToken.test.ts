import { describe, expect, it } from "@effect/vitest";

import { withoutWebhookUrlToken } from "./webhookUrlToken.ts";

describe("withoutWebhookUrlToken", () => {
  it("withholds the token of every webhook URL form the server prints", () => {
    const key = "0123456789abcdef0123456789abcdef";
    expect(
      withoutWebhookUrlToken(
        [
          `https://spacetime.test/v1/database/t3-relay/route/hooks?t3=${key}/scheduled-task%3A7f3a9c1e/whk_secretvalue`,
          "http://127.0.0.1:3773/api/hooks/task-1/whk_secretvalue",
          "https://relay.test/v1/hooks/0123456789abcdef/task-1/whk_secretvalue",
        ].join(" "),
      ),
    ).toBe(
      [
        `https://spacetime.test/v1/database/t3-relay/route/hooks?t3=${key}/scheduled-task%3A7f3a9c1e/[withheld]`,
        "http://127.0.0.1:3773/api/hooks/task-1/[withheld]",
        "https://relay.test/v1/hooks/0123456789abcdef/task-1/[withheld]",
      ].join(" "),
    );
  });
});
