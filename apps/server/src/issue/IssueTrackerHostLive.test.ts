import { CABRICODE_KIND } from "@cabricode/issue-tracker-cabricode/shared/issueUrl";
import { describe, expect, it } from "@effect/vitest";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  CLOUD_LINK_REVOKED,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
  readIssueTrackerCredential,
} from "./IssueTrackerHostLive.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("issue tracker credential storage", () => {
  it("keeps a key alone as the bare key, the way one was saved before trackers had fields", () => {
    const credential = { token: "lin_api_123", fields: {} };
    expect(encodeIssueTrackerCredential(credential)).toEqual(bytes("lin_api_123"));
    expect(decodeIssueTrackerCredential(bytes("lin_api_123"))).toEqual(credential);
  });

  it.effect("signs CabriCode in with the machine's link, until a key is saved or it unlinks", () =>
    Effect.gen(function* () {
      const link = {
        [RELAY_URL_SECRET]: "https://cloud.test",
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET]: "link-credential",
      };
      const read = (saved: Record<string, string>, tracker = CABRICODE_KIND) =>
        readIssueTrackerCredential(
          {
            get: (name: string) =>
              Effect.succeed(Option.map(Option.fromNullishOr(saved[name]), bytes)),
          },
          tracker,
          null,
        ).pipe(Effect.map(Option.getOrNull));
      expect(yield* read(link)).toEqual({
        token: "link-credential",
        fields: { server: "https://cloud.test" },
      });
      const saved = { token: "api-key", fields: { server: "https://other.test" } };
      const stored = new TextDecoder().decode(encodeIssueTrackerCredential(saved));
      expect(yield* read({ ...link, [issueTrackerSecretName(CABRICODE_KIND)]: stored })).toEqual(
        saved,
      );
      expect(yield* read({ ...link, [CLOUD_LINK_REVOKED]: "1" })).toBeNull();
      expect(yield* read(link, IssueTrackerKind.make("linear"))).toBeNull();
    }),
  );
});
