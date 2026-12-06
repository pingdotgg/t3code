import {
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  type ThreadHandoffOption,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  heldMachinePickBlockReason,
  linkableUrls,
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
    awaitingAdoption: false,
    sideChat: false,
    subagent: false,
    handoff: null,
    failureDismissed: false,
    openMoveRequest: false,
  };

  it("offers them only when the thread can move and no other move is open", () => {
    expect(machinePickAvailable(base)).toBe(true);
    for (const blocked of [
      { canMove: false },
      { sourceConnected: false },
      { archived: true },
      { awaitingAdoption: true },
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
  const reachable = { linksUnlessLinked: true, urls: ["https://box.example.com/"] };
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
      block({ target: { linksUnlessLinked: true, urls: ["http://box.tail1234.ts.net:4773/"] } }),
    ).toBeNull();
  });

  it("greys out a machine reached only over plain http on the LAN, either way", () => {
    const lanOnly = { linksUnlessLinked: true, urls: ["http://192.168.1.30:4773/"] };
    expect(block({ target: lanOnly })).toBe("no-safe-address");
    expect(block({ source: lanOnly })).toBe("no-safe-address-back");
    // A Tailscale IPv4 address without Serve is plain http too.
    const tailnetIp = { linksUnlessLinked: true, urls: ["http://100.101.102.103:4773/"] };
    expect(block({ target: tailnetIp })).toBe("no-safe-address");
    expect(block({ target: { linksUnlessLinked: true, urls: [] } })).toBe("no-address");
    expect(block({ source: { linksUnlessLinked: true, urls: [] } })).toBe("no-address-back");
  });

  it("says why in order: versions, permission, addresses, then the link back", () => {
    expect(block({ source: { ...reachable, linksUnlessLinked: false }, mayLink: false })).toBe(
      "update-source",
    );
    expect(block({ target: { ...reachable, linksUnlessLinked: false }, mayLink: false })).toBe(
      "update",
    );
    expect(block({ mayLink: false, target: { linksUnlessLinked: true, urls: [] } })).toBe(
      "permission",
    );
    expect(block({ linkBackAccess: "read-only" })).toBe("restricted-back");
  });
});
