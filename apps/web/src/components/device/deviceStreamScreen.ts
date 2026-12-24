import type { DeviceScreenSize } from "@t3tools/client-runtime/device/stream";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

export const deviceScreenKey = (environmentId: EnvironmentId, hostId: string, deviceId: string) =>
  `${environmentId}\u0000${hostId}\u0000${deviceId}`;

/**
 * The screen one view's stream last reported, null while that view streams nothing.
 * Keyed by view, not device: two views of one device stream independently, and one
 * ending must not clear the other's size. The mini player lays out its frame from it.
 */
export const deviceStreamScreenAtom = Atom.family((viewId: string) =>
  Atom.make<DeviceScreenSize | null>(null).pipe(Atom.withLabel(`device-stream-screen:${viewId}`)),
);

/**
 * The 3D or flat view the user chose for a device, null until they choose. Keyed by
 * device and kept alive, not view state: leaving the thread unmounts the view, and
 * coming back must not undo the choice.
 */
export const devicePresentationAtom = Atom.family((deviceKey: string) =>
  Atom.make<"phone" | "flat" | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`device-presentation:${deviceKey}`),
  ),
);
