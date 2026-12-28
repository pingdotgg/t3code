import { mSource } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { refusalMessage } from "./ProviderSignIn";

const messageOf = (code: string) => refusalMessage(code, mSource);

describe("a refused provider sign-in", () => {
  // The codes `checkSsoUser` in apps/cloud sends for people whose email domain is accepted.
  it.each(["invitation_required", "account_disabled", "account_not_linked", "email_not_verified"])(
    "does not blame the email domain for %s",
    (code) => expect(messageOf(code)).not.toBe(messageOf("email_domain_not_allowed")),
  );
});
