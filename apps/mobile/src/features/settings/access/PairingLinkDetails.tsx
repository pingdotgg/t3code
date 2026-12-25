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
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, Share, View } from "react-native";
import Svg, { Path } from "react-native-svg";

import { EnvironmentMachineSymbol } from "../../../components/EnvironmentMachineSymbol";
import { SymbolView } from "../../../components/ui/AppSymbol";
import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { MatrixListRow } from "../components/EnvironmentMatrix";
import { SettingsSection } from "../components/SettingsSection";
import { SettingsSelectRow } from "../components/SettingsSelectRow";
import { useForgetEndedPairingLinks } from "./accessClients";
import { PermissionTable } from "./PermissionTable";
import { shouldShowPairingLinkStatusWarning } from "./pairing-link-status.logic";
import { useEnvironmentAccess, usePairingShareOptions } from "./useEnvironmentAccess";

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
  const gt = useGT();
  const m = useMessages();
  const { environment, link } = props;
  const { environmentId } = environment;
  const nowMs = useVisibleSecondClock(true);
  useForgetEndedPairingLinks(nowMs);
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
  const left = openLinkLeft(Date.parse(link.expiresAt) - toServerClock(environmentId, nowMs));

  const revoke = async () => {
    if (!readEnvironmentScope(environmentId, AuthAccessWriteScope)) return;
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
    Dialog.alert(
      gt`Could not revoke pairing link`,
      accessFailureMessage(squashAtomCommandFailure(result), environment.label, m) ??
        gt`The action could not be completed. Try again.`,
    );
  };

  return (
    <>
      {credential === null ? null : (
        <View className="items-center gap-3">
          {option === null ? null : <PairingQrCode url={option.url} />}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Copy code`}
            accessibilityValue={{ text: credential }}
            hitSlop={8}
            onPress={() => copyTextWithHaptic(credential, { target: "pairing code" })}
            className="active:opacity-60"
          >
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              className="text-center font-mono text-2xl tracking-widest text-foreground"
            >
              {credential}
            </Text>
          </Pressable>
          {option === null ? (
            <Text textRole="footnote" className="text-center text-foreground-muted">
              {gt`No address to share. Enter this code instead.`}
            </Text>
          ) : null}
        </View>
      )}
      <SettingsSection
        separated
        footer={[
          credential === null
            ? gt`The code is only shown on the device that made it.`
            : gt`Works once, for one device.`,
          ...(shouldShowPairingLinkStatusWarning(connected, canRead, error !== null)
            ? [gt`It may have been used already. This connection can't tell.`]
            : []),
        ].join(" ")}
      >
        <SettingsSelectRow
          label={gt`Environment`}
          value={environment.label}
          valueIcon={
            <EnvironmentMachineSymbol
              kind={environment.machine}
              size={18}
              tintColorClassName="accent-icon-muted"
            />
          }
          actions={[]}
          onSelect={() => {}}
        />
        <SettingsSelectRow
          label={gt`Label`}
          value={link.label ?? gt`None`}
          actions={[]}
          onSelect={() => {}}
        />
        <MatrixListRow
          title={gt`Permissions`}
          value={m(grantedPermissionsLabel(link.scopes))}
          accessibilityLabel={[gt`Permissions`, m(grantedPermissionsLabel(link.scopes))].join(", ")}
          trailing={
            <View className="min-h-11 justify-center pr-3">
              <SymbolView
                name={showsPermissions ? "chevron.up" : "chevron.down"}
                size={14}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </View>
          }
          onPress={() => setShowsPermissions(!showsPermissions)}
        />
        <SettingsSelectRow label={gt`Expires`} value={m(left)} actions={[]} onSelect={() => {}} />
        {option !== null && options.length > 1 ? (
          <SettingsSelectRow
            label={gt`Address`}
            value={option.label}
            actions={options.map((candidate) => ({
              id: candidate.id,
              title: candidate.label,
              subtitle: candidate.detail,
              state: candidate.id === option.id ? ("on" as const) : ("off" as const),
            }))}
            onSelect={setOptionId}
          />
        ) : null}
      </SettingsSection>
      {showsPermissions ? (
        <PermissionTable environments={[{ ...environment, online: true, scopes: link.scopes }]} />
      ) : null}
      <SettingsSection separated>
        {option === null ? null : (
          <ListActionRow
            icon="doc.on.doc"
            label={gt`Copy link`}
            onPress={() => copyTextWithHaptic(option.url, { target: "pairing link" })}
          />
        )}
        {option === null ? null : (
          <ListActionRow
            icon="square.and.arrow.up"
            label={gt({ context: "verb, opens the system share sheet" })`Share link`}
            onPress={() => {
              // Android ignores `url`. The rejection is dropped: it could repeat the link.
              Share.share(
                Platform.OS === "ios" ? { url: option.url } : { message: option.url },
              ).catch(() => undefined);
            }}
          />
        )}
        {credential === null && environment.online && environment.canCreateLink ? (
          <ListActionRow
            icon="plus"
            label={gt`New pairing link`}
            onPress={() => props.onCreateLink(environmentId)}
          />
        ) : null}
        {environment.canWrite ? (
          <ListActionRow
            icon="xmark.circle"
            tone="danger"
            label={revoking ? gt`Revoking…` : gt`Revoke link`}
            loading={revoking}
            onPress={() =>
              void Dialog.confirm({
                title: gt`Revoke this pairing link?`,
                message: gt`Nobody can pair with this link anymore.`,
                confirmText: gt`Revoke`,
                destructive: true,
                onConfirm: () => void revoke(),
              })
            }
          />
        ) : null}
      </SettingsSection>
    </>
  );
}

function PairingQrCode({ url }: { readonly url: string }) {
  const gt = useGT();
  const { path, size } = qrCodePath(url, "M", 2);
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={gt`Pairing link. Scan to open on another device`}
      className="overflow-hidden rounded-2xl bg-white p-2"
    >
      <Svg width={232} height={232} viewBox={`0 0 ${size} ${size}`}>
        <Path d={path} fill="#000" />
      </Svg>
    </View>
  );
}
