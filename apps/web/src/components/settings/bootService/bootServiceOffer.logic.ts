import type { BootServiceStartTrigger } from "@t3tools/contracts";

import type { BootServiceView } from "./bootServiceState";

export function bootServiceOfferStartTrigger({
  connected,
  supported,
  dismissed,
  canEnable,
  roomForRow,
  view,
}: {
  readonly connected: boolean;
  readonly supported: boolean;
  readonly dismissed: boolean;
  readonly canEnable: boolean;
  readonly roomForRow: boolean;
  readonly view: BootServiceView;
}): typeof BootServiceStartTrigger.Type | null {
  const eligible = connected && supported && !dismissed && canEnable && roomForRow;
  return eligible && view.kind === "ready" && view.status._tag === "off"
    ? view.status.startsAt
    : null;
}
