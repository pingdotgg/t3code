import {
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  type ThreadContextRecord,
  type ThreadHandoffOption,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import * as Result from "effect/Result";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  heldMachinePickBlockReason,
  heldPickNow,
  heldPickSendBlockReason,
  heldPickUnavailableReason,
  linkableUrls,
  linkOnSendCandidates,
  linkPickOnSend,
  type MachinePickRow,
  moveSendOutcome,
  sendMoveWithMessage,
  strandedThreadForMove,
  strandedThreadMoveReason,
  linkBothWays,
  linkOnSendBlock,
  linkOnSendRequest,
  linkOnSendUndo,
  machinePickAvailable,
  machinePickRows,
  returnedMoveMessage,
} from "./machinePick.ts";

const laptop = EnvironmentId.make("env-laptop");
const studio = EnvironmentId.make("env-studio");
const box = EnvironmentId.make("env-box");
const vps = EnvironmentId.make("env-vps");
const codex = ProviderInstanceId.make("codex");

const option = (
  environmentId: EnvironmentId,
  label: string,
  extra: Partial<ThreadHandoffOption> = {},
): ThreadHandoffOption => ({
  environmentId,
  label,
  projectId: ProjectId.make(`project-${label}`),
  reason: null,
  moveWithMessage: true,
  ...extra,
});

const rowsFor = (overrides: Partial<Parameters<typeof machinePickRows>[0]> = {}) =>
  machinePickRows({
    source: { environmentId: laptop, label: "Laptop", machine: "laptop", movesWithMessage: true },
    linked: [option(studio, "Studio")],
    unlinked: [],
    machines: new Map([[studio, "desktop"]]),
    connected: new Map(),
    provider: { instanceId: codex, label: "Codex" },
    ...overrides,
  });

describe("machine pick rows", () => {
  it("lists the thread's machine first, then linked and linkable machines", () => {
    const rows = rowsFor({
      unlinked: [{ environmentId: box, label: "Box", machine: "server", blocked: null }],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows.map((row) => [row.label, row.current, row.linksOnSend, row.reason])).toEqual([
      ["Laptop", true, false, null],
      ["Studio", false, false, null],
      ["Box", false, true, null],
    ]);
    expect(rows[1]?.machine).toBe("desktop");
    // A machine linked at send has no project yet, so it is asked for one at pick time.
    expect(rows[2]?.projectSelectionRequired).toBe(true);
  });

  it("greys out machines that cannot take the thread, with why", () => {
    const rows = rowsFor({
      linked: [
        option(studio, "Studio", { projectId: null, reason: "Not answering right now." }),
        // An older server leaves the field out.
        (({ moveWithMessage: _old, ...older }) => older)(option(vps, "VPS")),
      ],
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "no-address" },
        {
          environmentId: EnvironmentId.make("env-mini"),
          label: "Mini",
          machine: "desktop",
          blocked: "permission",
        },
      ],
      connected: new Map([
        [box, { movesWithMessage: true, providers: [{ instanceId: codex, enabled: true }] }],
        [EnvironmentId.make("env-mini"), { movesWithMessage: true, providers: null }],
      ]),
    });
    expect(rows.slice(1).map((row) => [row.label, row.reason])).toEqual([
      ["Studio", "Not answering right now."],
      ["VPS", "Update mTalk on VPS"],
      ["Box", "Laptop has no address for Box."],
      ["Mini", "This device cannot link these machines."],
    ]);
  });

  it("greys out a machine without the thread's provider, matched on its configured entry", () => {
    const rows = rowsFor({
      connected: new Map([
        [studio, { movesWithMessage: true, providers: [{ instanceId: codex, enabled: false }] }],
      ]),
    });
    expect(rows[1]?.reason).toBe("No Codex on Studio. Switch model first.");
    // Switching the model to one the machine has clears it.
    const switched = rowsFor({
      connected: new Map([
        [
          studio,
          {
            movesWithMessage: true,
            providers: [{ instanceId: ProviderInstanceId.make("claude"), enabled: true }],
          },
        ],
      ]),
      provider: { instanceId: ProviderInstanceId.make("claude"), label: "Claude" },
    });
    expect(switched[1]?.reason).toBeNull();
  });

  it("greys out a machine that cannot link back to the thread's", () => {
    const rows = rowsFor({
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "no-address-back" },
      ],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows[2]?.reason).toBe("Box has no address for Laptop.");
  });

  it("says a machine reached only over plain http has no name to link to, either way", () => {
    const reasonFor = (blocked: "no-safe-address" | "no-safe-address-back") =>
      rowsFor({
        unlinked: [{ environmentId: box, label: "Box", machine: "server", blocked }],
        connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
      })[2]?.reason;
    expect(reasonFor("no-safe-address")).toBe(
      "Box has no https or Tailscale name that Laptop can link to.",
    );
    expect(reasonFor("no-safe-address-back")).toBe(
      "Laptop has no https or Tailscale name that Box can link to.",
    );
  });

  it("greys out a machine to link on send when either machine is too old to", () => {
    const reasonFor = (blocked: "update" | "update-source") =>
      rowsFor({
        unlinked: [{ environmentId: box, label: "Box", machine: "server", blocked }],
        connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
      }).at(-1)?.reason;
    expect(reasonFor("update")).toBe("Update mTalk on Box");
    expect(reasonFor("update-source")).toBe("Update mTalk on Laptop");
  });

  it("greys out a machine that already links back with limited access, pointing to Settings", () => {
    const rows = rowsFor({
      unlinked: [
        { environmentId: box, label: "Box", machine: "server", blocked: "restricted-back" },
      ],
      connected: new Map([[box, { movesWithMessage: true, providers: null }]]),
    });
    expect(rows.at(-1)?.reason).toBe(
      "Box links to Laptop with limited access. Give it full access in Settings → Connections on Box.",
    );
  });

  it("greys out a machine whose provider lists models without the thread's", () => {
    const listed = (slugs: ReadonlyArray<string>) =>
      new Map([
        [
          studio,
          {
            movesWithMessage: true,
            providers: [
              { instanceId: codex, enabled: true, models: slugs.map((slug) => ({ slug })) },
            ],
          },
        ],
      ]);
    const provider = { instanceId: codex, label: "Codex", model: "gpt-5.5" };
    expect(rowsFor({ connected: listed(["gpt-5.4"]), provider })[1]?.reason).toBe(
      "No gpt-5.5 on Studio. Switch model first.",
    );
    expect(rowsFor({ connected: listed(["gpt-5.4", "gpt-5.5"]), provider })[1]?.reason).toBeNull();
    // One that lists no models takes any.
    expect(rowsFor({ connected: listed([]), provider })[1]?.reason).toBeNull();
    // A provider without a display name is named by its instance, never left blank.
    expect(
      rowsFor({
        connected: new Map([[studio, { movesWithMessage: true, providers: [] }]]),
        provider: { instanceId: codex, label: "" },
      })[1]?.reason,
    ).toBe("No codex on Studio. Switch model first.");
  });

  it("names this thread's machine when it is too old to move with a message", () => {
    const rows = rowsFor({
      source: {
        environmentId: laptop,
        label: "Laptop",
        machine: "laptop",
        movesWithMessage: false,
      },
    });
    expect(rows[1]?.reason).toBe("Update mTalk on Laptop");
  });

  it("keeps a machine whose project is still to choose pickable", () => {
    const rows = rowsFor({
      linked: [
        option(studio, "Studio", {
          projectId: null,
          reason: "Several projects there have this repository; pick one: a, b.",
          projectSelectionRequired: true,
        }),
      ],
    });
    expect(rows[1]).toMatchObject({ reason: null, projectSelectionRequired: true });
  });
});

describe("a held machine pick", () => {
  const pick = { environmentId: studio, label: "Studio" };

  it("blocks the send, keeping the pick, once the machine can no longer take the thread", () => {
    expect(heldMachinePickBlockReason(pick, rowsFor())).toBeNull();
    expect(heldMachinePickBlockReason(pick, null)).toBe("Checking Studio…");
    expect(heldMachinePickBlockReason(pick, rowsFor({ linked: [] }))).toBe(
      "Studio can no longer take this thread.",
    );
    expect(
      heldMachinePickBlockReason(
        pick,
        rowsFor({
          linked: [option(studio, "Studio", { projectId: null, reason: "The link expired." })],
        }),
      ),
    ).toBe("The link expired.");
    const choose = rowsFor({
      linked: [
        option(studio, "Studio", {
          projectId: null,
          reason: "pick one",
          projectSelectionRequired: true,
        }),
      ],
    });
    expect(heldMachinePickBlockReason(pick, choose)).toBe("Choose a project on Studio.");
    expect(
      heldMachinePickBlockReason({ ...pick, projectId: ProjectId.make("project-a") }, choose),
    ).toBeNull();
  });
});

describe("whether a started thread offers other machines", () => {
  const base = {
    canMove: true,
    sourceConnected: true,
    archived: false,
    linkOrigin: null,
    sideChat: false,
    subagent: false,
    handoff: null,
    failureDismissed: false,
    openMoveRequest: false,
  };

  it("offers them only when the thread can move and no other move is open", () => {
    expect(machinePickAvailable(base)).toBe(true);
    expect(
      machinePickAvailable({
        ...base,
        linkOrigin: { sessionId: "s", label: "Laptop", access: "full-access" },
      }),
    ).toBe(true);
    expect(
      machinePickAvailable({
        ...base,
        linkOrigin: { sessionId: "s", label: "Laptop", access: "read-only", adopted: true },
      }),
    ).toBe(true);
    for (const blocked of [
      { canMove: false },
      { sourceConnected: false },
      { archived: true },
      // Started here by an agent over a limited link, moved here or not: the server refuses it.
      { linkOrigin: { sessionId: "s", label: "Laptop", access: "read-only" as const } },
      { linkOrigin: { sessionId: "s", label: "Laptop" } },
      { sideChat: true },
      { subagent: true },
      { openMoveRequest: true },
    ]) {
      expect(machinePickAvailable({ ...base, ...blocked })).toBe(false);
    }
    const failed = {
      state: "failed" as const,
      handoffId: "h1",
      environmentId: studio,
      label: "Studio",
      lastError: "No answer.",
    };
    expect(machinePickAvailable({ ...base, handoff: failed })).toBe(false);
    expect(machinePickAvailable({ ...base, handoff: failed, failureDismissed: true })).toBe(true);
    // A failed move whose message came back is retried by sending it again.
    expect(
      machinePickAvailable({
        ...base,
        handoff: {
          ...failed,
          message: { messageId: MessageId.make("m") },
        },
      }),
    ).toBe(true);
    expect(machinePickAvailable({ ...base, handoff: { ...failed, messageReturned: true } })).toBe(
      true,
    );
    expect(
      machinePickAvailable({
        ...base,
        handoff: { state: "pending", handoffId: "h2", environmentId: studio, label: "Studio" },
      }),
    ).toBe(false);
  });
});

describe("a failed move's message", () => {
  const message = {
    messageId: MessageId.make("message-1"),
    text: "Run it there.",
    attachments: [],
  };

  it("comes back with the pick it was sent with", () => {
    const failed = {
      state: "failed" as const,
      handoffId: "h1",
      environmentId: studio,
      label: "Studio",
      lastError: "No answer.",
      message,
      projectId: ProjectId.make("project-studio"),
    };
    expect(returnedMoveMessage(failed)).toEqual({
      handoffId: "h1",
      message,
      pick: { environmentId: studio, label: "Studio", projectId: "project-studio" },
    });
    // An uncertain move keeps its message.
    expect(
      returnedMoveMessage({
        state: "departing",
        handoffId: "h1",
        environmentId: studio,
        label: "Studio",
        message,
      }),
    ).toBeNull();
  });
});

describe("linking on send", () => {
  interface Stored {
    readonly access: string;
    readonly linkedAt: number;
  }
  /**
   * Both machines' links as their servers keep them: a link is made unless one is there, and an
   * undo removes a link only while it is the one named.
   */
  const servers = (initial: Record<string, Stored> = {}) => {
    const links = new Map(Object.entries(initial));
    const calls: string[] = [];
    let clock = 100;
    const linkUnlessLinked = (key: string) => {
      calls.push(`link ${key}`);
      const existing = links.get(key);
      if (existing !== undefined) return { ...existing, alreadyLinked: true };
      const made = { access: "full-access", linkedAt: clock++ };
      links.set(key, made);
      return { ...made, alreadyLinked: false };
    };
    return {
      links,
      calls,
      linkThere: async () => linkUnlessLinked("laptop→box"),
      linkBack: async () => linkUnlessLinked("box→laptop"),
      unlinkThere: async (made: Stored) => {
        calls.push(`unlink laptop→box@${made.linkedAt}`);
        if (links.get("laptop→box")?.linkedAt !== made.linkedAt) return false;
        return links.delete("laptop→box");
      },
      /** Someone links again in Settings, replacing the stored link. */
      relink: (key: string, access: string) => links.set(key, { access, linkedAt: clock++ }),
    };
  };
  const reasons = {
    restrictedThere: "Laptop links to Box with limited access.",
    restrictedBack: "Box links to Laptop with limited access.",
    leftThere: (failure: string) => `${failure} A link to Box was left.`,
  };
  const send = (machines: ReturnType<typeof servers>, overrides: object = {}) =>
    linkBothWays({
      ...reasons,
      linkThere: machines.linkThere,
      linkBack: machines.linkBack,
      unlinkThere: machines.unlinkThere,
      ...overrides,
    });

  it("links there, then back, in that order", async () => {
    const machines = servers();
    await expect(send(machines)).resolves.toBeNull();
    expect(machines.calls).toEqual(["link laptop→box", "link box→laptop"]);
    expect([...machines.links.values()].map((link) => link.access)).toEqual([
      "full-access",
      "full-access",
    ]);
  });

  it("keeps a full-access link there as it is and links back", async () => {
    const machines = servers({ "laptop→box": { access: "full-access", linkedAt: 1 } });
    await expect(send(machines)).resolves.toBeNull();
    expect(machines.links.get("laptop→box")).toEqual({ access: "full-access", linkedAt: 1 });
    expect(machines.links.get("box→laptop")?.access).toBe("full-access");
  });

  it("stops at a limited link there, linking and undoing nothing", async () => {
    const machines = servers({ "laptop→box": { access: "read-only", linkedAt: 1 } });
    await expect(send(machines)).resolves.toBe(reasons.restrictedThere);
    expect(machines.calls).toEqual(["link laptop→box"]);
    expect([...machines.links]).toEqual([["laptop→box", { access: "read-only", linkedAt: 1 }]]);
  });

  it("undoes the link it made there when the machine links back with limited access", async () => {
    const machines = servers({ "box→laptop": { access: "approval-required", linkedAt: 1 } });
    await expect(send(machines)).resolves.toBe(reasons.restrictedBack);
    expect(machines.calls).toEqual(["link laptop→box", "link box→laptop", "unlink laptop→box@100"]);
    expect([...machines.links]).toEqual([
      ["box→laptop", { access: "approval-required", linkedAt: 1 }],
    ]);
  });

  it("never undoes a link there it did not make when the link back fails", async () => {
    const machines = servers({ "laptop→box": { access: "full-access", linkedAt: 1 } });
    await expect(send(machines, { linkBack: async () => "Box did not answer." })).resolves.toBe(
      "Box did not answer.",
    );
    expect(machines.calls).toEqual(["link laptop→box"]);
    expect(machines.links.get("laptop→box")).toEqual({ access: "full-access", linkedAt: 1 });
  });

  it("says a link was left when the one it made there was replaced before the undo", async () => {
    const machines = servers();
    const linkBack = async () => {
      machines.relink("laptop→box", "read-only");
      return "Box refused the code.";
    };
    await expect(send(machines, { linkBack })).resolves.toBe(
      "Box refused the code. A link to Box was left.",
    );
    expect(machines.links.get("laptop→box")).toEqual({ access: "read-only", linkedAt: 101 });
  });

  it("says a link was left when undoing it fails", async () => {
    const machines = servers();
    await expect(
      send(machines, {
        linkBack: async () => "Box refused the code.",
        unlinkThere: async () => Promise.reject(new Error("dropped")),
      }),
    ).resolves.toBe("Box refused the code. A link to Box was left.");
  });

  /** Runs each named step when its turn in `order` comes, whatever order they are called in. */
  const turns = (order: string[]) => {
    const waiting = new Map<string, () => void>();
    const wake = () => {
      const go = order[0] === undefined ? undefined : waiting.get(order[0]);
      if (go !== undefined) {
        waiting.delete(order[0]!);
        go();
      }
    };
    return async <T>(name: string, run: () => Promise<T>) => {
      await new Promise<void>((resolve) => {
        waiting.set(name, resolve);
        wake();
      });
      const result = await run();
      order.shift();
      wake();
      return result;
    };
  };

  it("two sends racing to link the same machines never undo each other's links", async () => {
    // A links there first; B finds it, links back; A finds B's link back.
    const machines = servers();
    const step = turns(["A there", "B there", "B back", "A back"]);
    const sendAs = (name: string) =>
      send(machines, {
        linkThere: () => step(`${name} there`, machines.linkThere),
        linkBack: () => step(`${name} back`, machines.linkBack),
      });
    await expect(Promise.all([sendAs("A"), sendAs("B")])).resolves.toEqual([null, null]);
    expect([...machines.links]).toEqual([
      ["laptop→box", { access: "full-access", linkedAt: 100 }],
      ["box→laptop", { access: "full-access", linkedAt: 101 }],
    ]);

    // B links there first; A finds it, then fails to link back: B's link stays.
    const again = servers();
    const next = turns(["B there", "A there", "B back", "A back"]);
    const [a, b] = await Promise.all([
      send(again, {
        linkThere: () => next("A there", again.linkThere),
        linkBack: () => next("A back", async () => "Box did not answer."),
      }),
      send(again, {
        linkThere: () => next("B there", again.linkThere),
        linkBack: () => next("B back", again.linkBack),
      }),
    ]);
    expect([a, b]).toEqual(["Box did not answer.", null]);
    expect(again.calls.filter((call) => call.startsWith("unlink"))).toEqual([]);
    expect(again.links.get("laptop→box")).toEqual({ access: "full-access", linkedAt: 100 });
  });
});

describe("the requests linking on send makes", () => {
  const studioUrls = [
    "http://192.168.1.20:4773/",
    "https://studio.example.com/",
    "http://studio.tail1234.ts.net:4773/",
  ];

  it("links with full access, unless already linked, only at the machine it means", () => {
    expect(
      linkOnSendRequest({ environmentId: studio, label: "Studio", urls: studioUrls }, "CODE-1"),
    ).toEqual({
      // A LAN address over plain http would carry the code unencrypted, so the server refuses it.
      url: "https://studio.example.com/",
      alternateUrls: ["http://studio.tail1234.ts.net:4773/"],
      pairingCode: "CODE-1",
      access: "full-access",
      expectedEnvironmentId: studio,
      expectedLabel: "Studio",
      unlessLinked: true,
    });
    expect(
      linkOnSendRequest(
        { environmentId: studio, label: " ", urls: ["https://studio.example.com/"] },
        "CODE-1",
      ),
    ).toEqual({
      url: "https://studio.example.com/",
      pairingCode: "CODE-1",
      access: "full-access",
      expectedEnvironmentId: studio,
      unlessLinked: true,
    });
  });

  it("has nothing to send to a machine reached only over plain http on the LAN", () => {
    expect(
      linkOnSendRequest(
        { environmentId: studio, label: "Studio", urls: ["http://192.168.1.20:4773/"] },
        "CODE-1",
      ),
    ).toBeNull();
  });

  it("undoes only the link it made, by when it was made", () => {
    const linkedAt = DateTime.makeUnsafe("2026-12-05T10:00:00.000Z");
    expect(linkOnSendUndo(studio, { linkedAt })).toEqual({ environmentId: studio, linkedAt });
  });

  it("keeps the addresses the server would send credentials to", () => {
    expect(
      linkableUrls([
        ...studioUrls,
        "http://100.101.102.103:4773/",
        "http://[fd7a:115c:a1e0::1]:4773/",
        "ftp://studio.example.com/",
        "not a url",
      ]),
    ).toEqual([
      "https://studio.example.com/",
      "http://studio.tail1234.ts.net:4773/",
      "http://[fd7a:115c:a1e0::1]:4773/",
    ]);
  });
});

describe("why a machine cannot link on send", () => {
  const reachable = {
    linksUnlessLinked: true,
    offersLinks: true,
    urls: ["https://box.example.com/"],
  };
  const block = (overrides: Partial<Parameters<typeof linkOnSendBlock>[0]> = {}) =>
    linkOnSendBlock({
      source: reachable,
      target: reachable,
      mayLink: true,
      linkBackAccess: undefined,
      ...overrides,
    });

  it("offers a machine both can reach that does not link back with less", () => {
    expect(block()).toBeNull();
    expect(block({ linkBackAccess: "full-access" })).toBeNull();
    expect(
      block({ target: { ...reachable, urls: ["http://box.tail1234.ts.net:4773/"] } }),
    ).toBeNull();
  });

  it("greys out a machine reached only over plain http on the LAN, either way", () => {
    const lanOnly = { ...reachable, urls: ["http://192.168.1.30:4773/"] };
    expect(block({ target: lanOnly })).toBe("no-safe-address");
    expect(block({ source: lanOnly })).toBe("no-safe-address-back");
    // A Tailscale IPv4 address without Serve is plain http too.
    const tailnetIp = { ...reachable, urls: ["http://100.101.102.103:4773/"] };
    expect(block({ target: tailnetIp })).toBe("no-safe-address");
    expect(block({ target: { ...reachable, urls: [] } })).toBe("no-address");
    expect(block({ source: { ...reachable, urls: [] } })).toBe("no-address-back");
  });

  it("says why in order: versions, permission, addresses, then the link back", () => {
    expect(block({ source: { ...reachable, linksUnlessLinked: false }, mayLink: false })).toBe(
      "update-source",
    );
    expect(block({ target: { ...reachable, linksUnlessLinked: false }, mayLink: false })).toBe(
      "update",
    );
    expect(block({ mayLink: false, target: { ...reachable, urls: [] } })).toBe("permission");
    expect(block({ linkBackAccess: "read-only" })).toBe("restricted-back");
  });

  it("names a machine whose Linked environments is off before blaming this device", () => {
    const off = { ...reachable, offersLinks: false };
    expect(block({ target: off, mayLink: false })).toBe("links-off");
    expect(block({ source: off, mayLink: false })).toBe("links-off-source");
  });
});

const row = (environmentId: EnvironmentId, label: string, extra: Partial<MachinePickRow> = {}) =>
  ({
    environmentId,
    label,
    machine: "server",
    current: false,
    linksOnSend: false,
    reason: null,
    projectId: null,
    projectSelectionRequired: false,
    ...extra,
  }) satisfies MachinePickRow;

describe("a held pick as the machines answer it", () => {
  const pick = { environmentId: studio, label: "Studio", linksOnSend: true as const };

  it("moves as a linked pick once its machine has been linked", () => {
    expect(heldPickNow(pick, [row(studio, "Studio")])).toEqual({
      environmentId: studio,
      label: "Studio",
    });
    expect(heldPickNow(pick, [row(studio, "Studio", { linksOnSend: true })])).toBe(pick);
    // Before the machines answer, the pick stays as it was made.
    expect(heldPickNow(pick, null)).toBe(pick);
    expect(heldPickNow(null, [row(studio, "Studio")])).toBeNull();
  });
});

describe("connected machines a pick could link on send", () => {
  it("asks each machine, and the thread's own, why not", () => {
    const candidates = linkOnSendCandidates({
      candidates: [
        { environmentId: studio, label: "Studio", machine: "laptop", urls: ["https://s.example/"] },
        { environmentId: box, label: "Box", machine: "server", urls: ["https://b.example/"] },
        { environmentId: vps, label: "VPS", machine: "server", urls: ["https://v.example/"] },
      ],
      sourceId: laptop,
      sourceUrls: ["https://l.example/"],
      linksUnlessLinked: (id) => id !== vps,
      offersLinks: (id) => id !== box,
      mayLink: () => true,
      linkBackAccess: () => undefined,
    });
    expect(
      candidates.map(({ environmentId, machine, blocked }) => [environmentId, machine, blocked]),
    ).toEqual([
      [studio, "laptop", null],
      [box, "server", "links-off"],
      [vps, "server", "update"],
    ]);
  });
});

describe("why a held pick cannot go while the thread cannot move at all", () => {
  const base = {
    machine: "Studio",
    openMoveRequest: false,
    handoff: null,
    failureDismissed: false,
    canMove: false,
    source: { label: "Laptop", offersLinks: true },
  };

  it("tells a device without the right apart from a machine with links off", () => {
    expect(heldPickUnavailableReason(base)).toBe("This app may not move threads on Laptop.");
    expect(
      heldPickUnavailableReason({ ...base, source: { label: "Laptop", offersLinks: false } }),
    ).toBe("Linked environments is off on Laptop");
    expect(heldPickUnavailableReason({ ...base, canMove: true })).toBe(
      "Studio can no longer take this thread.",
    );
    expect(heldPickUnavailableReason({ ...base, openMoveRequest: true })).toBe(
      "Answer the agent's request to move this thread first.",
    );
  });
});

describe("the reason a held pick blocks the next message", () => {
  const held = { environmentId: studio, label: "Studio", projectId: ProjectId.make("p") };
  const failedWithMessage = {
    state: "failed" as const,
    handoffId: "h1",
    environmentId: studio,
    label: "Studio",
    lastError: "No answer.",
    message: { messageId: MessageId.make("m") },
  };
  const input = {
    held,
    rows: [row(laptop, "Laptop", { current: true }), row(studio, "Studio")],
    available: true,
    unavailable: {
      openMoveRequest: false,
      handoff: null,
      failureDismissed: false,
      canMove: true,
      source: { label: "Laptop", offersLinks: true },
    },
    optionsError: null,
  };

  it("lets a pick the machines accept go", () => {
    expect(heldPickSendBlockReason(input)).toBeNull();
    expect(heldPickSendBlockReason({ ...input, held: null, available: false })).toBeNull();
  });

  it("puts what this device knows first: offline, then its outbox", () => {
    expect(
      heldPickSendBlockReason({
        ...input,
        device: { sourceConnected: false, outboxWaiting: true },
      }),
    ).toBe("Connect to move this thread.");
    expect(
      heldPickSendBlockReason({ ...input, device: { sourceConnected: true, outboxWaiting: true } }),
    ).toBe("A message is still waiting to send from this device. Send or discard it first.");
  });

  it("keeps a failed move's message from being replaced where it cannot come back", () => {
    const unavailable = { ...input.unavailable, handoff: failedWithMessage };
    expect(heldPickSendBlockReason({ ...input, unavailable, keepsFailedMessage: true })).toBe(
      "This thread holds a message that was not sent. Get it back on desktop or web first.",
    );
    // A client that takes the message back retries by sending.
    expect(heldPickSendBlockReason({ ...input, unavailable })).toBeNull();
  });

  it("then says why the thread cannot move, why asking failed, or what the machine said", () => {
    expect(heldPickSendBlockReason({ ...input, available: false })).toBe(
      "Studio can no longer take this thread.",
    );
    expect(heldPickSendBlockReason({ ...input, optionsError: "Box stopped answering." })).toBe(
      "Box stopped answering.",
    );
    expect(heldPickSendBlockReason({ ...input, rows: null })).toBe("Checking Studio…");
  });
});

describe("thread chips a moving message cannot take along", () => {
  const chip = (environmentId: EnvironmentId, title: string): ThreadContextRecord => ({
    version: 1,
    kind: "thread",
    contextId: ComposerContextId.make(`ctx-${title}`),
    label: title,
    environmentId,
    threadId: ThreadId.make(`thread-${title}`),
    title,
  });
  const reference = (record: ThreadContextRecord) =>
    formatComposerContextReference({
      kind: "thread",
      contextId: record.contextId,
      label: record.label,
    });
  const here = chip(laptop, "Here");
  const there = chip(box, "There");
  const stranded = (
    records: ReadonlyArray<ThreadContextRecord>,
    extra: Partial<Parameters<typeof strandedThreadForMove>[0]> = {},
  ) =>
    strandedThreadForMove({
      text: records.map(reference).join(" "),
      records,
      sourceId: laptop,
      pick: { environmentId: studio, label: "Studio" },
      targetLinks: new Map(),
      targetLinksKnown: true,
      ...extra,
    });

  it("checks them against what the picked machine reads", () => {
    expect(stranded([there])).toEqual({ thread: there, unchecked: false });
    expect(stranded([there], { targetLinks: new Map([[box, "Box"]]) })).toBeNull();
    expect(stranded([here])?.thread).toEqual(here);
    // Linking on send links the picked machine back to the thread's.
    expect(
      stranded([here], { pick: { environmentId: studio, label: "Studio", linksOnSend: true } }),
    ).toBeNull();
  });

  it("trusts only the thread's own machine when the picked one cannot be asked", () => {
    expect(stranded([here], { targetLinksKnown: false })).toBeNull();
    const unchecked = stranded([there], { targetLinksKnown: false });
    expect(unchecked).toEqual({ thread: there, unchecked: true });
    expect(strandedThreadMoveReason(unchecked!, { pick: "Studio", owner: "Box" })).toBe(
      'This app can\'t check whether Studio can read "There". Remove it to send.',
    );
    expect(
      strandedThreadMoveReason(
        { thread: there, unchecked: false },
        { pick: "Studio", owner: null },
      ),
    ).toBe(
      "This machine's agent can't read \"There\". Remove it, or switch back to its machine to send.",
    );
  });
});

describe("how a move that carries a message stands once its start settles", () => {
  const messageId = "message-1";
  const moving = {
    state: "pending" as const,
    handoffId: "h1",
    environmentId: studio,
    label: "Studio",
    message: { messageId: MessageId.make(messageId) },
  };
  const failed = {
    state: "failed" as const,
    handoffId: "h1",
    environmentId: studio,
    label: "Studio",
    lastError: "Refused.",
  };
  const departed = {
    state: "departed" as const,
    handoffId: "h1",
    environmentId: studio,
    label: "Studio",
    threadId: ThreadId.make("thread:import:1"),
  };
  const outcome = (answer: Parameters<typeof moveSendOutcome>[0]["answer"], read?: unknown) =>
    moveSendOutcome({
      messageId,
      answer,
      read: async () => {
        if (read === "unasked") throw new Error("asked");
        return read as Awaited<ReturnType<Parameters<typeof moveSendOutcome>[0]["read"]>>;
      },
    }).then((result) => result.outcome);

  it("trusts the start's answer, an idle thread's finished move included", async () => {
    expect(await outcome(moving, "unasked")).toBe("moving");
    expect(await outcome(departed, "unasked")).toBe("moving");
    expect(await outcome({ ...failed, message: moving.message }, "unasked")).toBe("kept");
    expect(await outcome(failed, "unasked")).toBe("failed");
  });

  it("asks the server after a cut-off start, and says when it cannot tell", async () => {
    expect(await outcome(null, moving)).toBe("moving");
    expect(await outcome(null, { ...failed, message: moving.message })).toBe("kept");
    expect(await outcome(null, null)).toBe("failed");
    expect(await outcome(null, failed)).toBe("failed");
    expect(await outcome(null, undefined)).toBe("unknown");
    // A thread that left carries no message, so the start may have been this one.
    expect(await outcome(null, departed)).toBe("unknown");
  });
});

describe("linking on send", () => {
  const pick = { environmentId: studio, label: "Studio", linksOnSend: true as const };
  const source = { environmentId: laptop, label: "Laptop", urls: ["https://l.example/"] };
  const there = { environmentId: studio, label: "Studio", urls: ["https://s.example/"] };
  const linked = AsyncResult.success({
    environmentId: studio,
    label: "Studio",
    access: "full-access" as const,
    linkedAt: "2026-12-01T00:00:00.000Z",
  });
  const run = (overrides: Partial<Parameters<typeof linkPickOnSend>[0]> = {}) =>
    linkPickOnSend({
      pick,
      source,
      there,
      mintCode: async () => Result.succeed("code"),
      link: async () => linked as never,
      unlink: async () => AsyncResult.success({ removed: true }) as never,
      ...overrides,
    });

  it("says why it could not link, in words for each cause", async () => {
    expect(await run({ there: undefined })).toBe("Studio can no longer take this thread.");
    expect(
      await run({
        mintCode: async () => Result.fail({ _tag: "PeerPairingCodeError", reason: "not_allowed" }),
      }),
    ).toBe("This device cannot link these machines.");
    expect(await run({ mintCode: async () => Result.fail({ _tag: "PeerPairingCodeError" }) })).toBe(
      "Could not link these machines. Try again.",
    );
    expect(await run({ link: async () => AsyncResult.failure(Cause.interrupt()) })).toBe(
      "Linking was interrupted.",
    );
    expect(await run({ there: { ...there, urls: ["http://192.168.1.4:4773/"] } })).toBe(
      "No address reaches Studio.",
    );
  });

  it("links nothing for a pick that is already linked", async () => {
    let linkedOnce = false;
    expect(
      await run({
        pick: { environmentId: studio, label: "Studio" },
        link: async () => {
          linkedOnce = true;
          return linked as never;
        },
      }),
    ).toBeNull();
    expect(linkedOnce).toBe(false);
  });
});

describe("the steps a message that moves the thread takes", () => {
  const pending = {
    state: "pending" as const,
    handoffId: "h1",
    environmentId: studio,
    label: "Studio",
    message: { messageId: MessageId.make("message-1") },
  };
  const send = (overrides: Partial<Omit<Parameters<typeof sendMoveWithMessage>[0], "start">>) => {
    const start = vi.fn(async () => AsyncResult.success(pending));
    return {
      start,
      result: sendMoveWithMessage({
        messageId: "message-1",
        linkBeforeSend: async () => null,
        saveModes: [],
        start,
        read: async () => undefined,
        ...overrides,
      }),
    };
  };

  it("starts nothing after a link or a mode that did not take", async () => {
    const linkless = send({ linkBeforeSend: async () => "Could not link these machines." });
    expect(await linkless.result).toEqual({
      outcome: "failed",
      reason: "Could not link these machines.",
    });
    expect(linkless.start).not.toHaveBeenCalled();

    const refusedMode = send({
      saveModes: [
        async () => AsyncResult.success(undefined),
        async () => AsyncResult.failure(Cause.fail(new Error("Plan mode is off here."))),
      ],
    });
    expect(await refusedMode.result).toEqual({
      outcome: "failed",
      reason: "Plan mode is off here.",
    });
    expect(refusedMode.start).not.toHaveBeenCalled();
  });

  it("starts the move once every step took", async () => {
    const moved = send({ saveModes: [async () => AsyncResult.success(undefined)] });
    expect((await moved.result).outcome).toBe("moving");
    expect(moved.start).toHaveBeenCalledOnce();
  });
});
