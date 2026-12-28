import { studioApp, studioAppSignsIn, type StudioAppId } from "@t3tools/contracts/studio";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect, useRef, useState } from "react";

import { useServerConfigs } from "~/state/entities";

import { fetchFigcraftSession } from "./figcraftSessionClient";
import { startFigcraftSignIn } from "./figcraftSignIn.logic";
import type { StudioHostConnection } from "./studioHost";

/** Signs the company FigCraft build in to the company FigCraft server once the app is ready. */
export function useFigcraftSignIn(input: {
  environmentId: EnvironmentId;
  appId: StudioAppId;
  connection: StudioHostConnection | null;
  ready: boolean;
}): { notice: string | null } {
  const { environmentId, appId, connection, ready } = input;
  const [notice, setNotice] = useState<string | null>(null);
  const serverConfig = useServerConfigs().get(environmentId);
  const signIn = useRef<ReturnType<typeof startFigcraftSignIn> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mints tokens over RPC and posts them into the app frame on a timer
  useEffect(() => {
    if (!studioAppSignsIn(studioApp(appId)) || !connection || !ready) return;
    const started = startFigcraftSignIn({
      fetchSession: () => fetchFigcraftSession(environmentId),
      signIn: connection.signIn,
      onNotice: setNotice,
    });
    signIn.current = started;
    return () => {
      started.stop();
      if (signIn.current === started) signIn.current = null;
      setNotice(null);
    };
  }, [appId, connection, environmentId, ready]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a changed server config or settings (TruSphere bound, say) can make a failed sign-in succeed, so retry it at once
  useEffect(() => {
    signIn.current?.environmentChanged();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the config is the trigger, not an input
  }, [serverConfig]);

  return { notice };
}
