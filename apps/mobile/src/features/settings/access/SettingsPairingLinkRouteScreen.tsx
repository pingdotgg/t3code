import { useFocusEffect, type StaticScreenProps } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  createdPairingLinkEnded,
  delegatableScopes,
  matchingPairingScopePreset,
  pairingLinkUnavailableMessage,
  pairingScopePreset,
  pairingScopeWarning,
  selectedPairingScopes,
  selectPairingShareOption,
  togglePairingScopeSelection,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { qrCodePath } from "@t3tools/client-runtime/qr-code-path";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { rereadAuthAccess } from "@t3tools/client-runtime/state/auth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AuthAccessSnapshot,
  AuthAccessWriteScope,
  type AuthGrantScope,
} from "@t3tools/contracts";
import type { EnvironmentId } from "@t3tools/contracts";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Platform, type ScrollViewInstance, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Path } from "react-native-svg";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useContentTopInset } from "../../../components/ui/useBarInset";
import { copyTextWithHaptic } from "../../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../../state/atom-registry";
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
  /** See `createdPairingLinkEnded`. */
  readonly staleSnapshot: AuthAccessSnapshot | null;
}

export function SettingsPairingLinkRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const scroll = useRef<ScrollViewInstance | null>(null);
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
  const form = usePairingLinkForm({
    environmentId,
    visit,
    onCreated: (link) => {
      setEnded(false);
      setCreated(link);
    },
    // The error is in the first section, which the permissions can have scrolled away.
    onFailed: () => scroll.current?.scrollTo({ y: -contentTopInset }),
  });
  return (
    <SettingsScreen
      title={gt("New pairing link")}
      confirm={
        created !== null || form.unavailable !== null
          ? undefined
          : {
              label: gt("Create link"),
              disabled: form.selected.length === 0,
              loading: form.creating,
              onPress: () => void form.create(),
            }
      }
    >
      <ScreenScrollView
        ref={scroll}
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        // Lets the first section scroll clear of the bar.
        scrollToOverflowEnabled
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
            <PairingLinkForm form={form} />
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

/** What the new link will be, held by the page so its header can create it. */
function usePairingLinkForm({
  environmentId,
  visit,
  onCreated,
  onFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly visit: { readonly current: number };
  readonly onCreated: (link: CreatedLink) => void;
  readonly onFailed: () => void;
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
  const creatingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const delegatable = delegatableScopes(access.session);
  const selected = selectedPairingScopes(picked, delegatable);
  const unavailable = pairingLinkUnavailableMessage(access, messages);

  const create = async () => {
    if (
      creatingRef.current ||
      unavailable !== null ||
      selected.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selected.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    Keyboard.dismiss();
    const startedOn = visit.current;
    creatingRef.current = true;
    setCreating(true);
    setError(null);
    const trimmed = label.trim();
    const result = await createPairingCredential({
      environmentId,
      input: { ...(trimmed ? { label: trimmed } : {}), scopes: selected },
    });
    creatingRef.current = false;
    setCreating(false);
    if (result._tag === "Success") {
      if (startedOn !== visit.current) return;
      const { id, credential, expiresAt } = result.value;
      setLabel("");
      setPicked(null);
      onCreated({
        id,
        credential,
        expiresAt: DateTime.formatIso(expiresAt),
        staleSnapshot: access.canRead
          ? rereadAuthAccess(
              appAtomRegistry,
              authEnvironment.accessChanges({ environmentId, input: null }),
            )
          : null,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt("Failed to create pairing URL."),
      );
      onFailed();
    }
  };
  return {
    label,
    setLabel,
    selected,
    setSelected: setPicked,
    delegatable,
    unavailable,
    creating,
    error,
    create,
  };
}

function PairingLinkForm({ form }: { readonly form: ReturnType<typeof usePairingLinkForm> }) {
  const gt = useGT();
  const messages = useMessages();
  const { creating, delegatable, selected, setSelected } = form;
  if (form.unavailable !== null) {
    return <Text className="px-2 text-base text-foreground-muted">{form.unavailable}</Text>;
  }
  const preset = matchingPairingScopePreset(selected, delegatable);
  return (
    <>
      <SettingsSection
        problem={form.error ?? undefined}
        footer={gt(
          "Generate a one-time link that another device can use to pair with this backend as an authorized client.",
        )}
      >
        <ListInputRow
          label={gt("Label")}
          accessibilityLabel={gt("Client label (optional)")}
          value={form.label}
          onChangeText={form.setLabel}
          placeholder={gt("Optional")}
          disabled={creating}
          returnKeyType="done"
        />
      </SettingsSection>
      <SettingsSection
        title={gt("Permissions")}
        footer={gt("Limit what the paired client can do.")}
        separated
      >
        <ListChoiceRow
          label={gt("Standard", { $context: "standard permission preset" })}
          selected={preset === "standard"}
          disabled={creating}
          onPress={() => setSelected(pairingScopePreset("standard", delegatable))}
        />
        <ListChoiceRow
          label={gt("Read only")}
          selected={preset === "read-only"}
          disabled={creating}
          onPress={() => setSelected(pairingScopePreset("read-only", delegatable))}
        />
      </SettingsSection>
      <SettingsSection
        separated
        problem={selected.length === 0 ? gt("Select at least one permission.") : undefined}
      >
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
                  setSelected(togglePairingScopeSelection(selected, scope, checked))
                }
              />
            );
          },
        )}
      </SettingsSection>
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
  const { connected, canRead, snapshot, error } = useEnvironmentAccess(environmentId);
  const options = usePairingShareOptions(environmentId, created.credential);
  const [optionId, setOptionId] = useState<string | null>(null);
  const option = selectPairingShareOption(options, optionId, null);
  const nowMs = toServerClock(environmentId, useVisibleSecondClock(true));
  const hasEnded = createdPairingLinkEnded(created, snapshot, nowMs);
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
            <SettingsSection title={gt("Reach this machine via")} separated>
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
      {connected && canRead && error === null ? null : (
        <Text className="px-2 text-sm text-foreground-muted">
          {option === null
            ? gt(
                "This connection cannot see when the code is used or revoked, so it may already have stopped working.",
              )
            : gt(
                "This connection cannot see when the link is used or revoked, so it may already have stopped working.",
              )}
        </Text>
      )}
      <SettingsSection
        separated
        title={formatExpiresInLabel(created.expiresAt, nowMs, messages)}
        footer={
          option === null
            ? gt(
                "Anyone with this code can connect. It works once and is not shown again after you leave this page.",
              )
            : gt(
                "Anyone with this link can connect. It works once and is not shown again after you leave this page.",
              )
        }
      >
        {option === null ? null : (
          <ListActionRow
            icon="doc.on.doc"
            label={gt("Copy link")}
            onPress={() => copyTextWithHaptic(option.url, { target: "pairing link" })}
          />
        )}
        {option === null ? null : (
          <ListActionRow
            icon="square.and.arrow.up"
            label={gt("Share link", { $context: "verb, opens the system share sheet" })}
            onPress={() => {
              // Android ignores `url`. The rejection is dropped: it could repeat the link.
              Share.share(
                Platform.OS === "ios" ? { url: option.url } : { message: option.url },
              ).catch(() => undefined);
            }}
          />
        )}
        <ListActionRow
          icon="doc.on.doc"
          label={option === null ? gt("Copy code") : gt("Copy code only")}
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
      accessibilityLabel={gt("Pairing link. Scan to open on another device")}
      className="self-center overflow-hidden rounded-2xl bg-white p-2"
    >
      <Svg width={232} height={232} viewBox={`0 0 ${size} ${size}`}>
        <Path d={path} fill="#000" />
      </Svg>
    </View>
  );
}
