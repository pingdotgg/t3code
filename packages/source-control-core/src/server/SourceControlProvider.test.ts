import { assert, it } from "@effect/vitest";

import {
  repositoryNotFoundDetail,
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it("keeps clipped repository error details valid Unicode across surrogate boundaries", () => {
  const straddling = `team/${"a".repeat(250)}🚀`;
  const clipped = transportSafeSourceControlErrorValue(straddling);
  assert.strictEqual(clipped, `team/${"a".repeat(250)}`);
  assert.isTrue(clipped.isWellFormed());

  const detail = repositoryNotFoundDetail(straddling);
  assert.isTrue(detail.isWellFormed());
  assert.strictEqual(
    new TextDecoder().decode(new TextEncoder().encode(detail)),
    `Repository team/${"a".repeat(250)} was not found. Check the owner and name and try again.`,
  );

  const exactFit = `team/${"a".repeat(249)}🚀`;
  assert.strictEqual(transportSafeSourceControlErrorValue(exactFit), exactFit);
  assert.strictEqual(transportSafeSourceControlErrorValue(`${exactFit}x`), exactFit);
});

it.each([
  ["git@github.com:L3Tools/l3code.git", "L3Tools/l3code"],
  ["git@github.com:/L3Tools/l3code.git", "L3Tools/l3code"],
  ["github.com:L3Tools/l3code.git", "L3Tools/l3code"],
  ["github.com:/L3Tools/l3code.git", "L3Tools/l3code"],
  ["gitlab.com:L3Tools/platform/l3code", "L3Tools/platform/l3code"],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/L3Tools/l3code.git", "L3Tools/l3code"],
  ["https://github.com/L3Tools/l3code.git?view=compact", "L3Tools/l3code"],
  ["https://github.com/L3Tools/l3code.git#section", "L3Tools/l3code"],
  ["C:/repos/l3code", null],
  ["file:///tmp/L3Tools/l3code.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
