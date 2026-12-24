import { environmentPresentations } from "../../../state/presentation";
import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  createdPairingLinksAtom,
  rememberCreatedPairingLink,
} from "@t3tools/client-runtime/created-pairing-links";
import {
  delegatableScopes,
  matchingPairingScopePreset,
  pairingLinkUnavailableMessage,
  pairingScopePreset,
  pairingScopeHint,
  selectedPairingScopes,
  togglePairingScopeSelection,
} from "@t3tools/client-runtime/environment-access";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { rereadAuthAccess } from "@t3tools/client-runtime/state/auth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthGrantScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Keyboard, type ScrollViewInstance } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListInputRow } from "../../../components/ui/ListInputRow";
import { ListToggleRow } from "../../../components/ui/ListToggleRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useContentTopInset } from "../../../components/ui/useBarInset";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import { accessEnvironmentsAtom } from "./accessClients";
import { PairingLinkDetails } from "./PairingLinkDetails";
import { useEnvironmentAccess } from "./useEnvironmentAccess";

export function SettingsPairingLinkRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const { environmentId } = route.params;
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const contentTopInset = useContentTopInset();
  const scroll = useRef<ScrollViewInstance | null>(null);
  const navigation = useNavigation();
  const [createdId, setCreatedId] = useState<string | null>(null);
  const created = useAtomValue(createdPairingLinksAtom).find(({ id }) => id === createdId) ?? null;
  const environment = useAtomValue(accessEnvironmentsAtom).find(
    (candidate) => candidate.environmentId === environmentId,
  );
  const form = usePairingLinkForm({
    environmentId,
    onCreated: setCreatedId,
    // The error is in the first section, which the permissions can have scrolled away.
    onFailed: () => scroll.current?.scrollTo({ y: -contentTopInset }),
  });
  return (
    <SettingsScreen
      title={gt`New pairing link`}
      confirm={
        created !== null || form.unavailable !== null
          ? undefined
          : {
              label: gt`Create link`,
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
          environment === undefined ? null : (
            <PairingLinkDetails
              environment={environment}
              link={{
                id: created.id,
                scopes: created.scopes,
                expiresAt: created.expiresAt,
                ...(created.label === undefined ? {} : { label: created.label }),
              }}
              onRevoked={() => {
                if (navigation.isFocused()) navigation.goBack();
              }}
              onCreateLink={() => setCreatedId(null)}
            />
          )
        ) : (
          <>
            {createdId !== null ? (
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
  onCreated,
  onFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly onCreated: (id: string) => void;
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
  const [error, setError] = useState<string | null>(null);
  const delegatable = delegatableScopes(access.session);
  const selected = selectedPairingScopes(picked, delegatable);
  const unavailable = pairingLinkUnavailableMessage(access, messages);

  const create = async () => {
    if (
      creating ||
      unavailable !== null ||
      selected.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selected.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    Keyboard.dismiss();
    setCreating(true);
    setError(null);
    const trimmed = label.trim();
    const result = await createPairingCredential({
      environmentId,
      input: { ...(trimmed ? { label: trimmed } : {}), scopes: selected },
    });
    setCreating(false);
    if (result._tag === "Success") {
      const { id, credential, expiresAt } = result.value;
      setLabel("");
      setPicked(null);
      rememberCreatedPairingLink(
        appAtomRegistry,
        {
          id,
          environmentId,
          credential,
          label: trimmed || undefined,
          scopes: selected,
          expiresAt: DateTime.formatIso(expiresAt),
          staleSnapshot: access.canRead
            ? rereadAuthAccess(
                appAtomRegistry,
                authEnvironment.accessChanges({ environmentId, input: null }),
              )
            : null,
        },
        DateTime.toEpochMillis(expiresAt) - toServerClock(environmentId, Date.now()),
        environmentPresentations.presentationsAtom,
      );
      onCreated(id);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), messages) ??
          gt`Failed to create pairing URL.`,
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
      <SettingsSection problem={form.error ?? undefined} footer={gt`Works once, for one device.`}>
        <ListInputRow
          label={gt`Label`}
          accessibilityLabel={gt`Client label (optional)`}
          value={form.label}
          onChangeText={form.setLabel}
          placeholder={gt`Optional`}
          disabled={creating}
          returnKeyType="done"
        />
      </SettingsSection>
      <SettingsSection
        title={gt`Permissions`}
        footer={gt`Limit what the paired client can do.`}
        separated
      >
        <ListChoiceRow
          label={gt({ context: "standard permission preset" })`Standard`}
          selected={preset === "standard"}
          disabled={creating}
          onPress={() => setSelected(pairingScopePreset("standard", delegatable))}
        />
        <ListChoiceRow
          label={gt`Read only`}
          selected={preset === "read-only"}
          disabled={creating}
          onPress={() => setSelected(pairingScopePreset("read-only", delegatable))}
        />
      </SettingsSection>
      <SettingsSection
        separated
        problem={selected.length === 0 ? gt`Select at least one permission.` : undefined}
      >
        {AUTH_SCOPE_OPTIONS.filter(({ scope }) => delegatable.includes(scope)).map(
          ({ scope, title }) => {
            const on = selected.includes(scope);
            return (
              <ListToggleRow
                key={scope}
                label={messages(title)}
                description={pairingScopeHint(scope, messages)}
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
