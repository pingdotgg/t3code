import { useFocusEffect, type StaticScreenProps } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  delegatableScopes,
  pairingScopePreset,
  pairingScopeWarning,
  selectPairingShareOption,
  togglePairingScopeSelection,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { qrCodePath } from "@t3tools/client-runtime/qr-code-path";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthGrantScope, type EnvironmentId } from "@t3tools/contracts";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Platform, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { Button } from "../../../components/ui/Button";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { useEnvironmentAccess, usePairingShareOptions } from "./useEnvironmentAccess";

/** Lives only in this page's state: the credential is gone once the page loses focus. */
interface CreatedLink {
  readonly id: string;
  readonly credential: string;
  readonly expiresAt: string;
}

export function SettingsPairingLinkRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const [created, setCreated] = useState<CreatedLink | null>(null);
  const [ended, setEnded] = useState(false);
  // A link that arrives after the page was left belongs to nobody on screen, so it is dropped.
  const visit = useRef(0);
  useFocusEffect(
    useCallback(
      () => () => {
        visit.current += 1;
        setCreated(null);
      },
      [],
    ),
  );
  return (
    <SettingsScreen title={gt`New pairing link`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {created !== null ? (
          <SharePairingLink
            key={created.id}
            environmentId={environmentId}
            created={created}
            onEnded={() => {
              setCreated(null);
              setEnded(true);
            }}
          />
        ) : (
          <>
            {ended ? (
              <Text accessibilityLiveRegion="polite" className="px-2 text-sm text-foreground-muted">
                <T>That link was used, revoked or has expired.</T>
              </Text>
            ) : null}
            <PairingLinkForm
              environmentId={environmentId}
              visit={visit}
              onCreated={(link) => {
                setEnded(false);
                setCreated(link);
              }}
            />
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function PairingLinkForm({
  environmentId,
  visit,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly visit: { readonly current: number };
  readonly onCreated: (link: CreatedLink) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const access = useEnvironmentAccess(environmentId);
  const createPairingCredential = useAtomCommand(authEnvironment.createPairingCredential, {
    reportFailure: false,
  });
  const [label, setLabel] = useState("");
  // Null until changed, so the defaults follow the session's own grant once it is known.
  const [picked, setPicked] = useState<ReadonlyArray<AuthGrantScope> | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const delegatable = delegatableScopes(access.session);
  const selected = (picked ?? pairingScopePreset("standard", delegatable)).filter((scope) =>
    delegatable.includes(scope),
  );
  const unavailable =
    access.unavailable ??
    access.pairingDenial ??
    (access.canWrite ? null : gt`This connection does not have permission to manage access.`);
  if (unavailable !== null) {
    return <Text className="px-2 text-base text-foreground-muted">{unavailable}</Text>;
  }

  const create = async () => {
    if (
      creating ||
      selected.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selected.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    const startedOn = visit.current;
    setCreating(true);
    setError(null);
    const trimmed = label.trim();
    const result = await createPairingCredential({
      environmentId,
      input: { ...(trimmed ? { label: trimmed } : {}), scopes: selected },
    });
    setCreating(false);
    if (result._tag === "Success") {
      if (startedOn !== visit.current) return;
      const { id, credential, expiresAt } = result.value;
      onCreated({ id, credential, expiresAt: DateTime.formatIso(expiresAt) });
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Failed to create pairing URL.`,
      );
    }
  };

  return (
    <>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Generate a one-time link that another device can use to pair with this backend as an
          authorized client.
        </T>
      </Text>
      <SettingsSection title={gt`Client label (optional)`}>
        <AppTextInput
          accessibilityLabel={gt`Client label (optional)`}
          className="border-0 bg-transparent px-4"
          value={label}
          onChangeText={setLabel}
          placeholder={gt`e.g. Living room iPad`}
          editable={!creating}
          returnKeyType="done"
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Permissions`}
        footer={
          selected.length === 0
            ? gt`Select at least one permission.`
            : gt`Limit what the paired client can do.`
        }
      >
        <View className="flex-row gap-2 px-4 pt-3 pb-1">
          <Button
            size="compact"
            label={gt`Read only`}
            disabled={creating}
            onPress={() => setPicked(pairingScopePreset("read-only", delegatable))}
          />
          <Button
            size="compact"
            label={gt({ context: "standard permission preset" })`Standard`}
            disabled={creating}
            onPress={() => setPicked(pairingScopePreset("standard", delegatable))}
          />
        </View>
        {AUTH_SCOPE_OPTIONS.filter(({ scope }) => delegatable.includes(scope)).map(
          ({ scope, title, description }) => {
            const on = selected.includes(scope);
            const warning = on ? pairingScopeWarning(scope, messages) : null;
            return (
              <ListToggleRow
                key={scope}
                label={messages(title)}
                description={[messages(description), warning].filter(Boolean).join("\n")}
                disabled={creating}
                value={on}
                onValueChange={(checked) =>
                  setPicked(togglePairingScopeSelection(selected, scope, checked))
                }
              />
            );
          },
        )}
      </SettingsSection>
      {error !== null ? (
        <Text
          selectable
          accessibilityLiveRegion="polite"
          className="px-2 text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      <Button
        fullWidth
        tone="primary"
        label={creating ? gt`Creating…` : gt`Create link`}
        loading={creating}
        disabled={selected.length === 0}
        onPress={() => void create()}
      />
    </>
  );
}

function SharePairingLink({
  environmentId,
  created,
  onEnded,
}: {
  readonly environmentId: EnvironmentId;
  readonly created: CreatedLink;
  readonly onEnded: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { canRead, lists, error } = useEnvironmentAccess(environmentId);
  const options = usePairingShareOptions(environmentId, created.credential);
  const [optionId, setOptionId] = useState<string | null>(null);
  const option = selectPairingShareOption(options, optionId, null);
  const nowMs = toServerClock(environmentId, useVisibleSecondClock(true));
  // The list can trail the reply that carried this link, so only its going away means it ended.
  const listed = lists?.pairingLinks.some((link) => link.id === created.id) ?? false;
  const [wasListed, setWasListed] = useState(false);
  if (listed && !wasListed) setWasListed(true);
  const hasEnded =
    Date.parse(created.expiresAt) <= nowMs || (wasListed && lists !== null && !listed);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops the credential when the server or the clock ends the link
  useEffect(() => {
    if (hasEnded) onEnded();
  }, [hasEnded, onEnded]);
  if (hasEnded) return null;

  return (
    <>
      {option === null ? (
        <Text className="px-2 text-base text-foreground">
          <T>
            No address that another device could use is known for this environment, so there is no
            link to share. Copy the code and enter it on the other device with an address where it
            reaches this machine.
          </T>
        </Text>
      ) : (
        <>
          <PairingQrCode url={option.url} />
          {options.length > 1 ? (
            <SettingsSection title={gt`Reach this machine via`}>
              {options.map((candidate) => (
                <ListChoiceRow
                  key={candidate.id}
                  label={candidate.label}
                  description={candidate.detail}
                  selected={candidate.id === option.id}
                  onPress={() => setOptionId(candidate.id)}
                />
              ))}
            </SettingsSection>
          ) : (
            <Text className="px-2 text-center text-sm text-foreground-muted">{option.detail}</Text>
          )}
        </>
      )}
      {canRead && error === null ? null : (
        <Text className="px-2 text-sm text-foreground-muted">
          <T>
            This connection cannot see when the link is used or revoked, so it may already have
            stopped working.
          </T>
        </Text>
      )}
      <SettingsSection
        title={formatExpiresInLabel(created.expiresAt, nowMs, messages)}
        footer={gt`Anyone with this link can connect. It works once and is not shown again after you leave this page.`}
      >
        {option === null ? null : (
          <>
            <ListActionRow
              icon="doc.on.doc"
              label={gt`Copy link`}
              onPress={() => copyTextWithHaptic(option.url, { target: "pairing link" })}
            />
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
          </>
        )}
        <ListActionRow
          icon="doc.on.doc"
          label={option === null ? gt`Copy code` : gt`Copy code only`}
          onPress={() => copyTextWithHaptic(created.credential, { target: "pairing code" })}
        />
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
      className="self-center overflow-hidden rounded-2xl bg-white p-2"
    >
      <Svg width={232} height={232} viewBox={`0 0 ${size} ${size}`}>
        <Path d={path} fill="#000" />
      </Svg>
    </View>
  );
}
