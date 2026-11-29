import { KIN_SECTIONS_PAGE } from "@t3tools/client-runtime/kin/kinShell";

import { kinNewLeadTarget } from "../KinNewLeadButton";
import { useKinHost } from "../useKinHost";
import { KinSectionsSettings } from "./KinSectionSwitch";
import { KinSettingsPage } from "./KinSettingsLayout";
import type { KinSettingsTarget } from "./kinSettingsTarget";

/**
 * Settings › Sections: which parts of Kin the company uses, and Clients' own name. Settings passes
 * its company, kept while the host is offline; the old address finds the connected one.
 */
export function KinSectionsPage(props: { readonly target?: KinSettingsTarget }) {
  const connected = kinNewLeadTarget(useKinHost());
  const target = props.target ?? connected;
  return target === null ? null : (
    <KinSettingsPage purpose={KIN_SECTIONS_PAGE.intro}>
      <KinSectionsSettings {...target} />
    </KinSettingsPage>
  );
}
