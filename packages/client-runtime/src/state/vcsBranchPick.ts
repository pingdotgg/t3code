import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

interface Checkout {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

const NOT_PENDING = Atom.make(false);
const pendingPicks = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));
const isPending = Atom.family((key: string) => Atom.make((get) => get(pendingPicks(key)) > 0));
const checkoutKey = ({ environmentId, cwd }: Checkout) => JSON.stringify([environmentId, cwd]);

/**
 * Whether a branch picked for this checkout is still being checked out. The picker can close
 * before Git is done, and a draft sent into the checkout then would be saved on the old branch.
 */
export const branchPickPendingAtom = (checkout: Checkout | null) =>
  checkout === null ? NOT_PENDING : isPending(checkoutKey(checkout));

/** Marks the checkout as switching until `pick` settles. */
export function trackBranchPick<A>(
  registry: AtomRegistry.AtomRegistry,
  checkout: Checkout,
  pick: Promise<A>,
): Promise<A> {
  const picks = pendingPicks(checkoutKey(checkout));
  registry.update(picks, (count) => count + 1);
  return pick.finally(() => registry.update(picks, (count) => count - 1));
}
