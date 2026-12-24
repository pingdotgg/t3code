import { assert, it } from "@effect/vitest";

import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { CLI_RELEASE_FEED_URL } from "@t3tools/shared/cliRelease";

import { updateMirror } from "./managedUpdates.ts";

const policyWithMirror = {
  organization: "Acme",
  limits: { updates: { mode: "auto", feedUrl: "https://updates.acme.test/t3code" } },
} as unknown as ManagedPolicyDocument;

it("updates from S3 Code's release feed by default", () => {
  assert.deepEqual(updateMirror(undefined, undefined), {
    organization: "S3 Code",
    feedUrl: CLI_RELEASE_FEED_URL,
  });
  assert.deepEqual(updateMirror(undefined, "  "), {
    organization: "S3 Code",
    feedUrl: CLI_RELEASE_FEED_URL,
  });
});

it("leaves updates to T3CODE_RELEASE_BASE_URL when it is set", () => {
  assert.equal(updateMirror(undefined, "https://mirror.example.com/t3code"), undefined);
});

it("prefers the policy's mirror over the feed and the environment", () => {
  const expected = { organization: "Acme", feedUrl: "https://updates.acme.test/t3code" };
  assert.deepEqual(updateMirror(policyWithMirror, undefined), expected);
  assert.deepEqual(updateMirror(policyWithMirror, "https://mirror.example.com/t3code"), expected);
});
