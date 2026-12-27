import { describe, expect, it } from "vite-plus/test";

import { canDeletePendingThreadCreationLocally } from "./threadOutbox.ts";

describe("canDeletePendingThreadCreationLocally", () => {
  it("allows local deletion only for an undispatched, undelivered queued creation absent from the server", () => {
    expect(
      canDeletePendingThreadCreationLocally({
        serverShellExists: false,
        creationDelivered: false,
        hasQueuedCreation: true,
        creationDispatchedToServer: false,
      }),
    ).toBe(true);
  });

  it.each([
    [
      "server shell already exists",
      {
        serverShellExists: true,
        creationDelivered: false,
        hasQueuedCreation: true,
        creationDispatchedToServer: false,
      },
    ],
    [
      "creation delivery was already acknowledged",
      {
        serverShellExists: false,
        creationDelivered: true,
        hasQueuedCreation: true,
        creationDispatchedToServer: false,
      },
    ],
    [
      "no queued creation exists in the outbox",
      {
        serverShellExists: false,
        creationDelivered: false,
        hasQueuedCreation: false,
        creationDispatchedToServer: false,
      },
    ],
    [
      "startTurn was already dispatched to the server",
      {
        serverShellExists: false,
        creationDelivered: false,
        hasQueuedCreation: true,
        creationDispatchedToServer: true,
      },
    ],
  ])("falls back to server deletion when %s", (_label, input) => {
    expect(canDeletePendingThreadCreationLocally(input)).toBe(false);
  });
});
