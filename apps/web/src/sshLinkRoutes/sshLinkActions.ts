import type { EnvironmentId } from "@t3tools/contracts";

import type { SshLinkAction } from "./sshLinkRoutes.logic";

export type SshLinkOps = {
  readonly mintCode: (peer: EnvironmentId) => Promise<string>;
  readonly link: (
    holder: EnvironmentId,
    input: { url: string; pairingCode: string; access: "approval-required" },
  ) => Promise<{ readonly environmentId: EnvironmentId }>;
  readonly unlink: (holder: EnvironmentId, peer: EnvironmentId) => Promise<void>;
};

/**
 * Loopback links cannot carry `expectedEnvironmentId`, so a link that answers as someone else
 * (a different machine behind the same port) is detected here and removed again. Unlinking is by
 * environment, so it is skipped when the holder already linked that environment before this action.
 */
export async function runSshLinkAction(
  action: SshLinkAction,
  ops: SshLinkOps,
  holderLinkedBefore: ReadonlyArray<EnvironmentId>,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly failure: unknown }> {
  const { pair } = action;
  try {
    if (action._tag === "Replace") await ops.unlink(pair.holder, pair.peer);
    const pairingCode = await ops.mintCode(pair.peer);
    const linked = await ops.link(pair.holder, {
      url: pair.url,
      pairingCode,
      access: "approval-required",
    });
    if (linked.environmentId !== pair.peer) {
      if (!holderLinkedBefore.includes(linked.environmentId)) {
        await ops.unlink(pair.holder, linked.environmentId);
      }
      return {
        ok: false,
        failure: new Error(`${pair.url} answered as another environment.`),
      };
    }
    return { ok: true };
  } catch (failure) {
    return { ok: false, failure };
  }
}
