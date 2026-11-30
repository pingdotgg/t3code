import { describe, expect, it } from "vite-plus/test";

import { kinTroubleWords } from "./kinHostCare.ts";

const at = (iso: string) => iso.slice(11, 16);
const since = "2026-11-30T10:00:00.000Z";

describe("kinTroubleWords for stopped mailboxes", () => {
  it.each([
    [
      0,
      "Dispatch stopped being read at 10:00. New mail there isn't reaching Kin; signing it in again usually fixes it.",
    ],
    [
      1,
      "Dispatch and 1 other mailbox stopped being read at 10:00. New mail there isn't reaching Kin; signing them in again usually fixes it.",
    ],
    [
      2,
      "Dispatch and 2 other mailboxes stopped being read at 10:00. New mail there isn't reaching Kin; signing them in again usually fixes it.",
    ],
  ])("names the first mailbox and %i others", (more, what) => {
    expect(
      kinTroubleWords(
        {
          cause: "connection",
          count: 0,
          agents: [],
          connection: { connectionId: "dispatch", name: "Dispatch", since, more },
        },
        at,
      ),
    ).toMatchObject({
      what,
      doing: null,
      actions: ["open_connection"],
      actionLabels: { open_connection: "Sign in again" },
    });
  });

  it("keeps the words and action for an existing agent-stopped connection", () => {
    expect(
      kinTroubleWords(
        {
          cause: "connection",
          count: 1,
          agents: [{ name: "Finance" }],
          connection: { connectionId: "dispatch", name: "Dispatch" },
        },
        at,
      ),
    ).toEqual({
      what: "Dispatch needs signing in again, and Finance needed it.",
      doing: null,
      actions: ["open_connection"],
    });
  });
});
