import { Atom } from "effect/reactivity";
import { UiAtom } from "effect/ui";
import * as Schema from "effect/Schema";

const TICK_MS = 30_000;

/**
 * The wall clock as an ISO string: read when the first reader mounts, then every half minute while
 * one stays mounted. Readers decide ages, wake-ups and snooze presets from it, so their `update`
 * and `view` stay pure functions of what they read.
 */
const nowAtom = Atom.make((get) => {
  const timer = setInterval(() => get.setSelf(new Date().toISOString()), TICK_MS);
  get.addFinalizer(() => clearInterval(timer));
  return new Date().toISOString();
});

export const SidebarClock = UiAtom.share(nowAtom, { name: "SidebarClock", schema: Schema.String });
