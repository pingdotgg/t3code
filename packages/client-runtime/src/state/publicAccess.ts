/**
 * Fork-owned client state for Public access: what a host's public URL is, how its tunnel is doing,
 * and the draft a settings form edits. Pure helpers plus one atom family, so web and mobile share it.
 */
import type {
  AdvertisedEndpoint,
  EnvironmentId,
  PublicAccessSettings,
  PublicAccessStatus,
  PublicAccessTunnelProvider,
  ServerConfig,
  ServerPublicAccess,
} from "@t3tools/contracts";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import { Atom } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

export const PUBLIC_ACCESS_FUNNEL_PORTS = [8443, 10000] as const;
const PUBLIC_ACCESS_DEFAULT_FUNNEL_PORT = 8443;

interface PublicAccessProviderInfo {
  readonly provider: PublicAccessTunnelProvider;
  readonly installUrl: string;
  /** What the optional name field means for this provider; null when the provider takes none. */
  readonly nameKind: "zrok-share" | "ngrok-domain" | null;
  readonly hasPort: boolean;
  /** Without a name the URL changes on every start, which webhooks cannot follow. */
  readonly ephemeralWithoutName: boolean;
}

export const PUBLIC_ACCESS_PROVIDERS: ReadonlyArray<PublicAccessProviderInfo> = [
  {
    provider: "tailscale-funnel",
    installUrl: "https://tailscale.com/download",
    nameKind: null,
    hasPort: true,
    ephemeralWithoutName: false,
  },
  {
    provider: "zrok",
    installUrl: "https://docs.zrok.io/docs/guides/install/",
    nameKind: "zrok-share",
    hasPort: false,
    ephemeralWithoutName: true,
  },
  {
    provider: "ngrok",
    installUrl: "https://ngrok.com/download",
    nameKind: "ngrok-domain",
    hasPort: false,
    ephemeralWithoutName: true,
  },
  {
    provider: "cloudflared",
    installUrl:
      "https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/",
    nameKind: null,
    hasPort: false,
    ephemeralWithoutName: true,
  },
];

export function publicAccessProviderInfo(
  provider: PublicAccessTunnelProvider,
): PublicAccessProviderInfo {
  return PUBLIC_ACCESS_PROVIDERS.find((info) => info.provider === provider)!;
}

export function publicAccessProviderLabel(
  provider: PublicAccessTunnelProvider,
  resolve: M = mFallback,
): string {
  switch (provider) {
    case "tailscale-funnel":
      return resolve(msg("Tailscale Funnel"));
    case "zrok":
      return resolve(msg("zrok"));
    case "ngrok":
      return resolve(msg("ngrok"));
    case "cloudflared":
      return resolve(msg("cloudflared"));
  }
}

/** Public access's line for a tunnel that is starting, failed or not installed; null otherwise. */
export function publicAccessTunnelStatusText(
  tunnel: PublicAccessStatus,
  resolve: M = mFallback,
): string | null {
  switch (tunnel.state) {
    case "off":
    case "running":
      return null;
    case "starting":
      return resolve(
        msg`Starting ${{ provider: publicAccessProviderLabel(tunnel.provider, resolve) }}…`,
      );
    case "failed":
      return resolve(
        msg`${{ provider: publicAccessProviderLabel(tunnel.provider, resolve) }} failed: ${{ error: tunnel.error }}`,
      );
    case "cli-missing":
      return resolve(
        msg`The ${{ provider: publicAccessProviderLabel(tunnel.provider, resolve) }} command is not installed on this machine.`,
      );
  }
}

export type PublicAccessMode = "off" | "url" | "tunnel";

export interface PublicAccessDraft {
  readonly mode: PublicAccessMode;
  readonly url: string;
  readonly provider: PublicAccessTunnelProvider;
  readonly name: string;
  readonly port: number;
}

export function publicAccessDraftFromSettings(
  settings: PublicAccessSettings | undefined,
): PublicAccessDraft {
  return {
    mode: settings?.tunnel ? "tunnel" : settings?.url ? "url" : "off",
    url: settings?.url ?? "",
    provider: settings?.tunnel?.provider ?? "tailscale-funnel",
    name: settings?.tunnel?.name ?? "",
    port:
      PUBLIC_ACCESS_FUNNEL_PORTS.find((port) => port === settings?.tunnel?.port) ??
      PUBLIC_ACCESS_DEFAULT_FUNNEL_PORT,
  };
}

export type PublicAccessDraftResult =
  | {
      readonly ok: true;
      /** The value for `ServerSettingsPatch.publicAccess`; null clears the setting. */
      readonly settings: PublicAccessSettings | null;
      /** An `http://` URL: credentials travel unencrypted. */
      readonly insecure: boolean;
    }
  | { readonly ok: false; readonly reason: "invalid-url" };

export function resolvePublicAccessDraft(draft: PublicAccessDraft): PublicAccessDraftResult {
  if (draft.mode === "off") return { ok: true, settings: null, insecure: false };
  if (draft.mode === "url") {
    const result = normalizePublicUrl(draft.url);
    return result.ok
      ? { ok: true, settings: { url: result.url }, insecure: result.insecure }
      : { ok: false, reason: "invalid-url" };
  }
  const info = publicAccessProviderInfo(draft.provider);
  const name = draft.name.trim();
  return {
    ok: true,
    insecure: false,
    settings: {
      tunnel: {
        provider: draft.provider,
        ...(info.nameKind !== null && name !== "" ? { name } : {}),
        ...(info.hasPort ? { port: draft.port } : {}),
      },
    },
  };
}

/** Whether a tunnel's URL changes between starts, so it is no use for webhooks. */
export function publicAccessTunnelIsEphemeral(draft: PublicAccessDraft): boolean {
  return (
    draft.mode === "tunnel" &&
    publicAccessProviderInfo(draft.provider).ephemeralWithoutName &&
    (publicAccessProviderInfo(draft.provider).nameKind === null || draft.name.trim() === "")
  );
}

export function publicAccessDraftsEqual(a: PublicAccessDraft, b: PublicAccessDraft): boolean {
  const left = resolvePublicAccessDraft(a);
  const right = resolvePublicAccessDraft(b);
  if (!left.ok || !right.ok) return false;
  return JSON.stringify(left.settings) === JSON.stringify(right.settings);
}

/** The public URL as a pairing endpoint, listed first and chosen by default over local addresses. */
export function publicAccessAdvertisedEndpoint(
  publicAccess: Pick<ServerPublicAccess, "effectiveUrl"> | undefined,
  label: string,
): AdvertisedEndpoint | null {
  const url = publicAccess?.effectiveUrl;
  if (url === undefined) return null;
  const wsBaseUrl = url.replace(/^http/u, "ws");
  return {
    id: "public-access:url",
    label,
    provider: { id: "public-access", label, kind: "tunnel", isAddon: false },
    httpBaseUrl: url,
    wsBaseUrl,
    reachability: "public",
    compatibility: { hostedHttpsApp: "unknown", desktopApp: "compatible" },
    source: "server",
    status: "available",
    isDefault: true,
  };
}

/** Read-only projection of a server config's public access, `off` when the host reports none. */
function readPublicAccess(
  config: Pick<ServerConfig, "publicAccess"> | null | undefined,
): ServerPublicAccess {
  return config?.publicAccess ?? { tunnel: { state: "off" } };
}

/** Atoms over one environment's public access, built on the host app's presentation atoms. */
export function createPublicAccessAtoms(input: {
  readonly presentationAtom: (environmentId: EnvironmentId) => Atom.Atom<{
    readonly serverConfig: Pick<ServerConfig, "publicAccess" | "settings"> | null;
  } | null>;
}) {
  const publicAccessAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      readPublicAccess(get(input.presentationAtom(environmentId))?.serverConfig),
    ).pipe(Atom.withLabel(`public-access:${environmentId}`)),
  );
  const publicAccessSettingsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => get(input.presentationAtom(environmentId))?.serverConfig?.settings.publicAccess,
    ).pipe(Atom.withLabel(`public-access-settings:${environmentId}`)),
  );
  return { publicAccessAtom, publicAccessSettingsAtom };
}
