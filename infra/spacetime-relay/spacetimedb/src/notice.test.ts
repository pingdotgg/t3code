import { describe, expect, it } from "vite-plus/test";

import { deletedUserEmail, NOTICE_REPLY_TO, sendDeletionNotice } from "./notice.ts";
import { jsonReply, recordingHttp } from "./testKit.ts";

const config = { api_token: "token", account_id: "acct", from: "noreply@mail.example.com" };

describe("deletedUserEmail", () => {
  it("reads the primary address from Clerk's nested user", () => {
    const data = {
      id: "user_1",
      user: {
        primary_email_address_id: "idn_2",
        email_addresses: [
          { id: "idn_1", email_address: "old@example.com" },
          { id: "idn_2", email_address: "me@example.com" },
        ],
      },
    };
    expect(deletedUserEmail(data)).toBe("me@example.com");
  });

  it("finds none in an older delivery or a malformed address", () => {
    expect(deletedUserEmail({ id: "user_1" })).toBeNull();
    expect(deletedUserEmail(null)).toBeNull();
    const malformed = {
      user: {
        primary_email_address_id: "idn_1",
        email_addresses: [{ id: "idn_1", email_address: "not an address" }],
      },
    };
    expect(deletedUserEmail(malformed)).toBeNull();
  });
});

describe("sendDeletionNotice", () => {
  it("sends the notice from the configured address", () => {
    const { http, requests } = recordingHttp(() =>
      jsonReply(200, { success: true, result: { delivered: ["me@example.com"] } }),
    );
    sendDeletionNotice(http, config, "me@example.com");
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request!.url).toBe(
      "https://api.cloudflare.com/client/v4/accounts/acct/email/sending/send",
    );
    expect(request!.headers.authorization).toBe("Bearer token");
    expect(JSON.parse(request!.body)).toMatchObject({
      from: "noreply@mail.example.com",
      to: "me@example.com",
      reply_to: NOTICE_REPLY_TO,
      subject: "Your T3 Code account has been deleted",
    });
  });

  it("throws Cloudflare's reason so the job retries", () => {
    const { http } = recordingHttp(() =>
      jsonReply(409, {
        success: false,
        errors: [{ code: 10206, message: "email.sending.error.sending_not_ready" }],
      }),
    );
    expect(() => sendDeletionNotice(http, config, "me@example.com")).toThrow(/10206/);
  });
});
