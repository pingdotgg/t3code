import { KinDealStagesSettings } from "../KinDealsSetting";
import type { KinSettingsTarget } from "./kinSettingsTarget";

/** Settings → Deals. */
export function KinDealsPage(props: KinSettingsTarget) {
  return <KinDealStagesSettings {...props} />;
}
