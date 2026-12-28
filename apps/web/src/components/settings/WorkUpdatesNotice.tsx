import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

/**
 * Why a Work build's last update check could not use the Work channel, in place of the version
 * row's usual description. Null for public builds and when the channel answered.
 */
export function useWorkUpdatesDescription(
  state: Pick<DesktopUpdateState, "workFeedProblem" | "message"> | null,
): ReactNode | null {
  const gt = useGT();
  switch (state?.workFeedProblem) {
    case undefined:
      return null;
    case "not-connected":
      return (
        <>
          {gt`Connect to TruSphere to get Work updates.`}{" "}
          <Link
            to="/settings/messaging"
            hash="trusphere-connection"
            className="underline"
            data-testid="work-updates-connect"
          >
            <T>Open TruSphere connection</T>
          </Link>
        </>
      );
    case "disabled":
      return gt`Work updates aren't enabled for you. Ask an admin to turn them on.`;
    case "not-published":
      return gt`No Work update published yet.`;
    case "error":
      return state.message ?? gt`Couldn't reach the Work update channel.`;
  }
}
