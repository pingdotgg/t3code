import { assert, describe, it } from "@effect/vitest";

import {
  isMuseApproveButtonLabel,
  isMuseDeclineButtonLabel,
  summarizeMuseApprovalPrompt,
} from "./MuseBrowser.ts";

describe("MuseBrowser approval helpers", () => {
  it("recognizes Muse approve and decline button labels", () => {
    for (const label of ["Approve", "Allow", "Allow once", "Allow always", "Confirm", "Accept"]) {
      assert.isTrue(isMuseApproveButtonLabel(label), `expected approve: ${label}`);
      assert.isFalse(isMuseDeclineButtonLabel(label), `unexpected decline: ${label}`);
    }
    for (const label of ["Deny", "Reject", "Decline", "Don't allow", "Cancel", "Block"]) {
      assert.isTrue(isMuseDeclineButtonLabel(label), `expected decline: ${label}`);
      assert.isFalse(isMuseApproveButtonLabel(label), `unexpected approve: ${label}`);
    }
    assert.isFalse(isMuseApproveButtonLabel("Send"));
    assert.isFalse(isMuseDeclineButtonLabel("Copy"));
  });

  it("summarizes an approval container without repeating button labels", () => {
    const summary = summarizeMuseApprovalPrompt({
      lines: [
        "Allow Muse to send email",
        "To: jane@acme.com — Subject: Follow up",
        "Allow",
        "Deny",
      ],
      acceptLabel: "Allow",
      declineLabel: "Deny",
    });
    assert.deepEqual(summary, {
      action: "Allow Muse to send email",
      reason: "To: jane@acme.com — Subject: Follow up",
    });
  });
});
