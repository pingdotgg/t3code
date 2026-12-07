import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { runSshLinkAction, type SshLinkOps } from "./sshLinkActions";
import type { SshLinkAction, SshLinkPair } from "./sshLinkRoutes.logic";

const HOLDER = EnvironmentId.make("environment-holder");
const PEER = EnvironmentId.make("environment-peer");
const OTHER = EnvironmentId.make("environment-impostor");
const pair: SshLinkPair = {
  routeKey: "route-box",
  holder: HOLDER,
  peer: PEER,
  url: "http://127.0.0.1:20001",
};
const replace: SshLinkAction = { _tag: "Replace", pair, access: "full-access" };

function fakeOps(overrides: Partial<SshLinkOps> = {}) {
  const calls: Array<ReadonlyArray<unknown>> = [];
  const ops: SshLinkOps = {
    mintCode: async (peer, access) => {
      calls.push(["mint", peer, access]);
      return "code-1";
    },
    link: async (holder, input) => {
      calls.push(["link", holder, input]);
      return { environmentId: PEER };
    },
    unlink: async (holder, peer) => {
      calls.push(["unlink", holder, peer]);
    },
    ...overrides,
  };
  return { ops, calls };
}

describe("runSshLinkAction", () => {
  it("mints on the peer and links on the holder with approval-required access for a first link", async () => {
    const { ops, calls } = fakeOps();
    expect(await runSshLinkAction({ _tag: "Link", pair }, ops, [])).toEqual({ ok: true });
    expect(calls).toEqual([
      ["mint", PEER, "approval-required"],
      [
        "link",
        HOLDER,
        { url: "http://127.0.0.1:20001", pairingCode: "code-1", access: "approval-required" },
      ],
    ]);
  });

  it.each(["read-only", "approval-required", "auto-accept-edits", "auto", "full-access"] as const)(
    "unlinks the old link, then mints and links with its %s access",
    async (access) => {
      const { ops, calls } = fakeOps();
      expect(await runSshLinkAction({ _tag: "Replace", pair, access }, ops, [PEER])).toEqual({
        ok: true,
      });
      expect(calls).toEqual([
        ["unlink", HOLDER, PEER],
        ["mint", PEER, access],
        ["link", HOLDER, { url: "http://127.0.0.1:20001", pairingCode: "code-1", access }],
      ]);
    },
  );

  it("stops before linking when minting fails, and returns that failure", async () => {
    const failure = new Error("no session");
    const { ops, calls } = fakeOps({
      mintCode: async () => {
        throw failure;
      },
    });
    expect(await runSshLinkAction({ _tag: "Link", pair }, ops, [])).toEqual({ ok: false, failure });
    expect(calls).toEqual([]);
  });

  it("stops before minting when the unlink of a replace fails", async () => {
    const failure = new Error("unlink refused");
    const { ops, calls } = fakeOps({
      unlink: async () => {
        throw failure;
      },
    });
    expect(await runSshLinkAction(replace, ops, [PEER])).toEqual({
      ok: false,
      failure,
    });
    expect(calls).toEqual([]);
  });

  it("returns a replacement minting failure before attempting to link", async () => {
    const failure = new Error("mint refused");
    const { ops, calls } = fakeOps();
    const mintCode: SshLinkOps["mintCode"] = async (peer, access) => {
      calls.push(["mint", peer, access]);
      throw failure;
    };
    expect(await runSshLinkAction(replace, { ...ops, mintCode }, [PEER])).toEqual({
      ok: false,
      failure,
    });
    expect(calls).toEqual([
      ["unlink", HOLDER, PEER],
      ["mint", PEER, "full-access"],
    ]);
  });

  it("returns a replacement link failure without retrying at a different access level", async () => {
    const failure = new Error("link refused");
    const { ops, calls } = fakeOps();
    const link: SshLinkOps["link"] = async (holder, input) => {
      calls.push(["link", holder, input]);
      throw failure;
    };
    expect(await runSshLinkAction(replace, { ...ops, link }, [PEER])).toEqual({
      ok: false,
      failure,
    });
    expect(calls).toEqual([
      ["unlink", HOLDER, PEER],
      ["mint", PEER, "full-access"],
      [
        "link",
        HOLDER,
        { url: "http://127.0.0.1:20001", pairingCode: "code-1", access: "full-access" },
      ],
    ]);
  });

  it("returns the failure when the link is refused, without unlinking anything", async () => {
    const failure = new Error("refused");
    const { ops, calls } = fakeOps({
      link: async () => {
        throw failure;
      },
    });
    expect(await runSshLinkAction({ _tag: "Link", pair }, ops, [])).toEqual({ ok: false, failure });
    expect(calls).toEqual([["mint", PEER, "approval-required"]]);
  });

  it("unlinks a link that answered as another environment and reports a failure", async () => {
    const { ops, calls } = fakeOps({
      link: async () => ({ environmentId: OTHER }),
    });
    const result = await runSshLinkAction({ _tag: "Link", pair }, ops, []);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure).toBeInstanceOf(Error);
      expect(String((result.failure as Error).message)).toContain("another environment");
    }
    expect(calls).toEqual([
      ["mint", PEER, "approval-required"],
      ["unlink", HOLDER, OTHER],
    ]);
  });

  it("keeps a link the holder already had to the answering environment and reports a failure", async () => {
    const { ops, calls } = fakeOps({
      link: async () => ({ environmentId: OTHER }),
    });
    const result = await runSshLinkAction({ _tag: "Link", pair }, ops, [OTHER]);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(String((result.failure as Error).message)).toContain("another environment");
    }
    expect(calls).toEqual([["mint", PEER, "approval-required"]]);
  });

  it("reports a failure when removing the wrong link fails too", async () => {
    const failure = new Error("unlink failed");
    const { ops } = fakeOps({
      link: async () => ({ environmentId: OTHER }),
      unlink: async () => {
        throw failure;
      },
    });
    expect(await runSshLinkAction({ _tag: "Link", pair }, ops, [])).toEqual({ ok: false, failure });
  });
});
