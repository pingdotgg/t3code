import {
  resolveTeamRelayAccountConfig,
  type TeamRelayAccountConfig,
} from "@t3tools/client-runtime/team-relay-account";
import { MOBILE_IDENTITY } from "@t3tools/shared/installIdentity";

declare const __TRUCODE_TEAM_RELAY_URL__: string | undefined;
declare const __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__: string | undefined;

export const TEAM_RELAY_CONFIG: TeamRelayAccountConfig | null = resolveTeamRelayAccountConfig({
  relayUrl: typeof __TRUCODE_TEAM_RELAY_URL__ === "undefined" ? "" : __TRUCODE_TEAM_RELAY_URL__,
  truSphereUrl:
    typeof __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__ === "undefined"
      ? ""
      : __TRUCODE_TEAM_RELAY_TRUSPHERE_URL__,
});

export const IS_TEAM_RELAY_ACCOUNT = TEAM_RELAY_CONFIG !== null;
export const TEAM_RELAY_RETURN_URL = `${MOBILE_IDENTITY.urlScheme}://auth/trusphere-return`;

// Production T3 Connect public configuration, the same values the store builds embed.
export const CLERK_PUBLISHABLE_KEY = "pk_live_Y2xlcmsudDMuY29kZXMk";
export const CLERK_RELAY_JWT_TEMPLATE = "t3-relay";
export const RELAY_URL = TEAM_RELAY_CONFIG?.relayUrl ?? "https://relay.t3.codes";
