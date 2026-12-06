import type { AuthPairingLink } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  connectDeviceApprovalPrompts,
  createApprovalPromptQueue,
  createWatchedKeyRegistry,
} from "./connectDeviceApproval";

const link = (id: string, createdAtMs: number, request?: AuthPairingLink["connectDeviceRequest"]) =>
  ({
    id,
    scopes: [],
    subject: "cloud-connect",
    createdAt: DateTime.makeUnsafe(createdAtMs),
    expiresAt: DateTime.makeUnsafe(createdAtMs + 600_000),
    ...(request ? { connectDeviceRequest: request } : {}),
  }) as unknown as AuthPairingLink;

describe("connectDeviceApprovalPrompts", () => {
  it("prompts once per waiting device, oldest first, and skips ordinary pairing links", () => {
    const pairingLinks = [
      link("newer", 2_000, { verificationCode: "WXYZ-2345" }),
      link("plain", 500),
      link("older", 1_000, {
        verificationCode: "ABCD-EFGH",
        client: { deviceType: "desktop", browser: "Chrome", os: "macOS" },
      }),
    ];

    const prompts = connectDeviceApprovalPrompts({
      environmentLabel: "Mac mini",
      pairingLinks,
      shownIds: new Set(["newer"]),
    });

    expect(prompts.map((prompt) => prompt.pairingLinkId)).toEqual(["older"]);
    expect(prompts[0]?.message).toContain("Chrome on macOS wants to connect to Mac mini");
    expect(prompts[0]?.message).toContain("ABCD-EFGH");
  });
});

describe("createApprovalPromptQueue", () => {
  it("shows one prompt at a time and offers a failed one again before the rest", () => {
    const shown: string[] = [];
    const answers: Array<(outcome: "done" | "retry" | "later") => void> = [];
    const queue = createApprovalPromptQueue<{ pairingLinkId: string }>((prompt, answer) => {
      shown.push(prompt.pairingLinkId);
      answers.push(answer);
    });

    queue.offer([{ pairingLinkId: "a" }, { pairingLinkId: "b" }]);
    queue.offer([{ pairingLinkId: "a" }]);
    expect(shown).toEqual(["a"]);

    answers.at(-1)!("retry");
    expect(shown).toEqual(["a", "a"]);
    answers.at(-1)!("done");
    expect(shown).toEqual(["a", "a", "b"]);
  });

  it("keeps an environment watched and its queued prompts alive while another window watches it", () => {
    const shown: string[] = [];
    const answers: Array<(outcome: "done" | "retry" | "later") => void> = [];
    const queue = createApprovalPromptQueue<{ pairingLinkId: string; environmentId: string }>(
      (prompt, answer) => {
        shown.push(prompt.pairingLinkId);
        answers.push(answer);
      },
    );
    const watched = createWatchedKeyRegistry<string>();
    const drop = (environmentId: string) =>
      queue.drop((prompt) => prompt.environmentId === environmentId);

    const stopWindowA = watched.watch("env-1", () => drop("env-1"));
    const stopWindowB = watched.watch("env-1", () => drop("env-1"));
    queue.offer([
      { pairingLinkId: "a", environmentId: "env-1" },
      { pairingLinkId: "b", environmentId: "env-1" },
    ]);

    stopWindowB();
    expect(watched.has("env-1")).toBe(true);
    answers.at(-1)!("done");
    expect(shown).toEqual(["a", "b"]);

    stopWindowA();
    expect(watched.has("env-1")).toBe(false);
    answers.at(-1)!("retry");
    expect(shown).toEqual(["a", "b"]);
  });
});
