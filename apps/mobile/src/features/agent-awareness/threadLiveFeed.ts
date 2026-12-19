import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { environmentThreads } from "../../state/threads";

/** Whether the open thread's screen is connected and showing its live feed, not a cached copy. */
export function threadHasLiveFeed(deepLink: string): boolean {
  const [, , environment, thread] = deepLink.split("/");
  if (!environment || !thread) return false;
  const environmentId = EnvironmentId.make(decodeURIComponent(environment));
  const presentation = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  );
  if (presentation?.connection.phase !== "connected") return false;
  const threadAtom = environmentThreads.stateAtom(
    environmentId,
    ThreadId.make(decodeURIComponent(thread)),
  );
  // The thread screen holds its detail; reading one nobody holds would start loading it.
  if (!appAtomRegistry.getNodes().has(threadAtom)) return false;
  return Option.exists(
    AsyncResult.value(appAtomRegistry.get(threadAtom)),
    ({ status }) => status === "live",
  );
}
