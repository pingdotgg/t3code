import type * as Socket from "effect/socket/Socket";

import { whenLaunchWorkMayRun } from "../lib/launchSettled";

/**
 * Keeps a socket's messages back until the first screen has drawn. The first screen shows cached
 * rows, and applying live data renders them again before they are visible.
 */
export function holdMessagesDuringLaunch(socket: Socket.WebSocketLike): Socket.WebSocketLike {
  let held: Array<() => void> | null = [];
  void whenLaunchWorkMayRun().then(() => {
    const deliver = held ?? [];
    held = null;
    for (const run of deliver) run();
  });
  const listeners = new Map<unknown, (event: never) => void>();
  const add = socket.addEventListener.bind(socket) as (...args: Array<unknown>) => void;
  const remove = socket.removeEventListener.bind(socket) as (...args: Array<unknown>) => void;
  socket.addEventListener = ((
    type: string,
    listener: (event: unknown) => void,
    options: unknown,
  ) => {
    if (type === "open") return add(type, listener, options);
    // A close must not overtake the messages that came before it.
    const wrapped = (event: unknown) => {
      if (held === null) listener(event);
      else held.push(() => listener(event));
    };
    listeners.set(listener, wrapped);
    add(type, wrapped, options);
  }) as typeof socket.addEventListener;
  socket.removeEventListener = ((type: string, listener: unknown, options: unknown) =>
    remove(
      type,
      listeners.get(listener) ?? listener,
      options,
    )) as typeof socket.removeEventListener;
  return socket;
}
