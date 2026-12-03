import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import {
  kinSocialCardActions,
  kinSocialCardTaps,
  kinSocialNoticeShown,
  type KinSocialNotice,
  type KinSocialWeekView,
} from "../kinSocial.ts";
import type { KinHookApp } from "./kinHookApp.ts";

export function makeKinSocialHooks<R, ER>(app: KinHookApp<R, ER>) {
  /** One tap at a time per card; a refusal shows in the owner's words until the card changes. */
  function useKinSocialTaps(
    environmentId: EnvironmentId,
    view: Pick<KinSocialWeekView, "widgetId" | "revision">,
  ) {
    const post = app.useAtomCommand(app.kinClient.widgetAction, { reportFailure: false });
    const canAct = useAtomValue(app.kinClient.widgetAction.permissionAtom(environmentId));
    const [taps] = useState(kinSocialCardTaps);
    const [pending, setPending] = useState<string | null>(null);
    const [notice, setNotice] = useState<KinSocialNotice>(null);
    const { press } = kinSocialCardActions({
      view,
      environmentId,
      newId: app.newId,
      taps,
      post,
      set: { pending: setPending, notice: setNotice },
    });
    return { canAct, pending, notice: kinSocialNoticeShown(notice, view), press };
  }

  return { useKinSocialTaps };
}
