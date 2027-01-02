import { MACHINE_SYMBOLS } from "@t3tools/client-runtime/machine-symbols";
import { useAtomValue } from "@effect/atom-react";
import {
  accessFailureMessage,
  type AccessEnvironment,
  grantedPermissionsLabel,
  openLinkLeft,
} from "@t3tools/client-runtime/access-matrix";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { createdPairingLinksAtom } from "@t3tools/client-runtime/created-pairing-links";
import {
  type AccessPairingLink,
  selectPairingShareOption,
} from "@t3tools/client-runtime/environment-access";
import { qrCodePath } from "@t3tools/client-runtime/qr-code-path";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { msg } from "gt-i18n";
import { Image, Text, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useMemo, useState } from "react";

import monoFont from "../../assets/fonts/MesloLGS-NF-Regular.ttf";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useIsFocused } from "../../lib/screenState.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { copyText } from "../../platform/native.ts";
import { authEnvironment } from "../../state/auth.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, rasterizeSvg, shareUrl } from "../../ui/uikit.ts";
import { useForgetEndedPairingLinks } from "./accessClients.ts";
import { ActionRow } from "./controls.tsx";
import { useEnvironmentAccess, usePairingShareOptions } from "./environmentAccess.ts";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { PermissionTable } from "./PermissionTable.tsx";

/**
 * A pairing link nobody has used yet. On the device that made it, it comes with the QR code and the
 * code itself; the server never shows them again, so any other device has the rest.
 */
export function PairingLinkDetails(props: {
  readonly environment: AccessEnvironment;
  readonly link: Pick<AccessPairingLink, "id" | "label" | "scopes" | "expiresAt">;
  readonly onRevoked: () => void;
  readonly onCreateLink: (environmentId: EnvironmentId) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const { environment, link } = props;
  const { environmentId } = environment;
  // Reads 0 while the page is covered, when nothing shows the time left.
  const clockMs = useSecondClock(useIsFocused());
  useForgetEndedPairingLinks(clockMs);
  const credential =
    useAtomValue(createdPairingLinksAtom).find(
      (created) => created.environmentId === environmentId && created.id === link.id,
    )?.credential ?? null;
  const { connected, canRead, error } = useEnvironmentAccess(environmentId);
  const options = usePairingShareOptions(environmentId, credential);
  const [optionId, setOptionId] = useState<string | null>(null);
  const option = credential === null ? null : selectPairingShareOption(options, optionId, null);
  const [showsPermissions, setShowsPermissions] = useState(false);
  const [revoking, setRevoking] = useState(false);

  const revoke = async () => {
    const confirmed = await confirmAlert({
      title: m(msg("Revoke this pairing link?")),
      message: m(msg("Nobody can pair with this link anymore.")),
      confirmTitle: m(msg("Revoke")),
      destructive: true,
    });
    if (!confirmed || !readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
    setRevoking(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.revokePairingLink,
      { environmentId, input: { id: link.id } },
      { reportFailure: false },
    );
    setRevoking(false);
    if (result._tag === "Success") return props.onRevoked();
    if (isAtomCommandInterrupted(result)) return;
    alert(
      mNow(msg("Could not revoke pairing link")),
      accessFailureMessage(squashAtomCommandFailure(result), environment.label, mNow) ??
        mNow(msg("The action could not be completed. Try again.")),
    );
  };

  return (
    <>
      {credential === null ? null : (
        <View layout={{ alignItems: "center", gap: 12 }}>
          {option === null ? null : <PairingQrCode url={option.url} />}
          <Pressable
            accessibilityTitle={`${m(msg("Copy code"))}, ${credential}`}
            onPress={() => void copyText(credential).catch(() => undefined)}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text font={monoFont} fontSize={24} color={theme.foreground} numberOfLines={1}>
              {credential}
            </Text>
          </Pressable>
          {option === null ? (
            <Text fontSize={14} color={theme.muted} numberOfLines={1}>
              {m(msg("No address to share. Enter this code instead."))}
            </Text>
          ) : null}
        </View>
      )}
      <GroupedSection
        separated
        footer={[
          credential === null
            ? m(msg("The code is only shown on the device that made it."))
            : m(msg("Works once, for one device.")),
          ...(connected && canRead && error === null
            ? []
            : [m(msg("It may have been used already. This connection can't tell."))]),
        ].join(" ")}
      >
        <MatrixListRow
          title={m(msg("Environment"))}
          value={environment.label}
          valueIcon={
            <Icon name={MACHINE_SYMBOLS[environment.machine]} size={18} color={theme.iconMuted} />
          }
        />
        <MatrixListRow title={m(msg("Label"))} value={link.label ?? m(msg("None"))} />
        <MatrixListRow
          title={m(msg("Permissions"))}
          value={m(grantedPermissionsLabel(link.scopes))}
          trailing={
            <Icon
              name={showsPermissions ? "chevron.up" : "chevron.down"}
              size={14}
              color={theme.chevron}
            />
          }
          onPress={() => setShowsPermissions(!showsPermissions)}
        />
        <MatrixListRow
          title={m(msg("Expires"))}
          value={
            clockMs === 0
              ? ""
              : m(openLinkLeft(Date.parse(link.expiresAt) - toServerClock(environmentId, clockMs)))
          }
        />
        {option !== null && options.length > 1 ? (
          <MatrixListRow
            title={m(msg("Address"))}
            value={option.label}
            menu={{
              items: options.map((candidate) => ({
                id: candidate.id,
                title: `${candidate.label} · ${candidate.detail}`,
                group: "",
                on: candidate.id === option.id,
              })),
              onSelect: setOptionId,
            }}
          />
        ) : null}
      </GroupedSection>
      {showsPermissions ? (
        <PermissionTable environments={[{ ...environment, online: true, scopes: link.scopes }]} />
      ) : null}
      <GroupedSection separated>
        {option === null ? null : (
          <ActionRow
            icon="doc.on.doc"
            title={m(msg("Copy link"))}
            onPress={() => void copyText(option.url).catch(() => undefined)}
          />
        )}
        {option === null ? null : (
          <ActionRow
            icon="square.and.arrow.up"
            title={m(msg({ context: "verb, opens the system share sheet" })`Share link`)}
            onPress={() => shareUrl(option.url)}
          />
        )}
        {credential === null && environment.online && environment.canCreateLink ? (
          <ActionRow
            icon="plus"
            title={m(msg("New pairing link"))}
            onPress={() => props.onCreateLink(environmentId)}
          />
        ) : null}
        {environment.canWrite ? (
          <ActionRow
            icon="xmark.circle"
            destructive
            title={m(msg("Revoke link"))}
            busy={revoking}
            busyTitle={m(msg("Revoking…"))}
            onPress={() => void revoke()}
          />
        ) : null}
      </GroupedSection>
    </>
  );
}

const QR_SIZE = 232;

function PairingQrCode({ url }: { readonly url: string }) {
  // Its own uncached loader: the app's shared SVG loaders keep their source, and this one is a
  // credential.
  const loader = useMemo(() => {
    const { path, size } = qrCodePath(url, "M", 2);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="${size}" height="${size}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
    return new ImageLoader(() => rasterizeSvg(svg, QR_SIZE * 3), { allowCaching: false });
  }, [url]);
  return (
    <View
      layout={{ padding: 8, overflow: "hidden" }}
      style={{ background: "#ffffff", cornerRadius: 16 }}
    >
      <Image image={loader} layout={{ width: QR_SIZE, height: QR_SIZE }} />
    </View>
  );
}
