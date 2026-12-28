import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StudioFigcraftSessionResult } from "@t3tools/contracts/studio";
import { getMessages } from "gt-react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { formatEnvironmentQueryError } from "~/state/query";
import { serverEnvironment } from "~/state/server";

/** What `studio.figcraftSession` answers: a short-lived token for the company FigCraft server. */
export type FigcraftSession = StudioFigcraftSessionResult;

/** Mints a FigCraft session on the environment's server; rejects with an Error naming the reason. */
export async function fetchFigcraftSession(environmentId: EnvironmentId): Promise<FigcraftSession> {
  const result = await runAtomCommand(
    appAtomRegistry,
    serverEnvironment.getStudioFigcraftSession,
    { environmentId, input: {} },
    { reportFailure: false },
  );
  if (result._tag === "Success") return result.value;
  throw new Error(formatEnvironmentQueryError(result.cause, await getMessages()));
}
