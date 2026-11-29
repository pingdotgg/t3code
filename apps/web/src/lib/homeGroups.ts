import {
  DEFAULT_HOME_ID,
  type EnvironmentId,
  type Home,
  isHomeThreadId,
  type ThreadId,
} from "@t3tools/contracts";

import type { ThreadGroupChoice } from "../components/threadActionMenu.logic";

/** The groups (never the default Home) a thread can join, and those watching it now. */
export function threadGroupChoices(
  homes: ReadonlyArray<Home>,
  thread: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
): {
  readonly addTo: ReadonlyArray<ThreadGroupChoice>;
  readonly removeFrom: ReadonlyArray<ThreadGroupChoice>;
} {
  const none = { addTo: [], removeFrom: [] };
  if (isHomeThreadId(thread.threadId)) return none;
  const groups = homes.filter((home) => home.id !== DEFAULT_HOME_ID);
  const watching = (home: Home) =>
    home.watches.some(
      (watch) => watch.environmentId === thread.environmentId && watch.threadId === thread.threadId,
    );
  const choice = (home: Home) => ({ id: home.id, name: home.name });
  return {
    addTo: groups.filter((home) => home.threadId !== null && !watching(home)).map(choice),
    removeFrom: groups.filter(watching).map(choice),
  };
}
