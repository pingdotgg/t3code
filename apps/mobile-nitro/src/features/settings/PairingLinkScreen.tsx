import { environmentPresentations } from "../../state/environments.ts";
import { useAtomValue } from "@effect/atom-react";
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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope, type AuthGrantScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ChoiceRow, FieldRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { accessEnvironmentsAtom } from "./accessClients.ts";
import { PairingLinkDetails } from "./PairingLinkDetails.tsx";
import { useEnvironmentAccess } from "./environmentAccess.ts";

/** Creates a pairing link, then shows it. */
export function PairingLinkScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["PairingLink"];
  const navigation = useNavigation();
  const [createdId, setCreatedId] = useState<string | null>(null);
  const created = useAtomValue(createdPairingLinksAtom).find(({ id }) => id === createdId) ?? null;
  const environment = useAtomValue(accessEnvironmentsAtom).find(
    (candidate) => candidate.environmentId === environmentId,
  );
  const [scrollTo, setScrollTo] = useState<{ readonly key: "label" } | null>(null);
  const form = usePairingLinkForm({
    environmentId,
    onCreated: setCreatedId,
    // The error is in the first section, which the permissions can have scrolled away.
    onFailed: () => setScrollTo({ key: "label" }),
  });
  const { creating, delegatable, selected, setSelected } = form;
  const preset = matchingPairingScopePreset(selected, delegatable);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("New pairing link")) }}
        {...(created !== null || form.unavailable !== null
          ? {}
          : {
              confirm: {
                label: m(msg("Create link")),
                disabled: selected.length === 0,
                busyLabel: creating ? m(msg("Creating…")) : undefined,
                onPress: () => void form.create(),
              },
            })}
      />
      {created !== null ? (
        <SettingsPage key="share">
          {environment === undefined ? null : (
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
          )}
        </SettingsPage>
      ) : form.unavailable !== null ? (
        <SettingsPage key="unavailable">
          <Note>{form.unavailable}</Note>
        </SettingsPage>
      ) : (
        <SettingsPage key="form" lazy scrollTo={scrollTo}>
          {createdId !== null ? (
            <Note key="ended">{m(msg("That link was used, revoked or has expired."))}</Note>
          ) : null}
          {/* Sections stay direct children: `scrollTo` finds them by key. */}
          <GroupedSection
            key="label"
            problem={form.error ?? undefined}
            footer={m(msg("Works once, for one device."))}
          >
            <FieldRow
              label={m(msg("Label"))}
              placeholder={m(msg("Optional"))}
              defaultValue={form.label}
              disabled={creating}
              onChange={form.setLabel}
            />
          </GroupedSection>
          <GroupedSection
            key="preset"
            title={m(msg("Permissions"))}
            footer={m(msg("Limit what the paired client can do."))}
            separated
          >
            <ChoiceRow
              title={m(msg({ context: "standard permission preset" })`Standard`)}
              selected={preset === "standard"}
              disabled={creating}
              onPress={() => setSelected(pairingScopePreset("standard", delegatable))}
            />
            <ChoiceRow
              title={m(msg("Read only"))}
              selected={preset === "read-only"}
              disabled={creating}
              onPress={() => setSelected(pairingScopePreset("read-only", delegatable))}
            />
          </GroupedSection>
          <GroupedSection
            key="scopes"
            separated
            problem={selected.length === 0 ? m(msg("Select at least one permission.")) : undefined}
          >
            {AUTH_SCOPE_OPTIONS.filter(({ scope }) => delegatable.includes(scope)).map(
              ({ scope, title }) => {
                const on = selected.includes(scope);
                const hint = pairingScopeHint(scope, m);
                return (
                  <ToggleRow
                    key={scope}
                    title={m(title)}
                    {...(hint === undefined ? {} : { description: hint })}
                    value={on}
                    disabled={creating}
                    onChange={(checked) =>
                      setSelected(togglePairingScopeSelection(selected, scope, checked))
                    }
                  />
                );
              },
            )}
          </GroupedSection>
        </SettingsPage>
      )}
    </View>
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
  const m = useMessages();
  const access = useEnvironmentAccess(environmentId);
  const [label, setLabel] = useState("");
  // Null until changed, so the defaults follow the session's own grant once it is known.
  const [picked, setPicked] = useState<ReadonlyArray<AuthGrantScope> | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const delegatable = delegatableScopes(access.session);
  const selected = selectedPairingScopes(picked, delegatable);
  const unavailable = pairingLinkUnavailableMessage(access, m);

  const create = async () => {
    if (
      creating ||
      unavailable !== null ||
      selected.length === 0 ||
      !readEnvironmentScope(environmentId, AuthAccessWriteScope) ||
      !selected.every((scope) => readEnvironmentScope(environmentId, scope))
    )
      return;
    dismissKeyboard();
    setCreating(true);
    setError(null);
    const trimmed = label.trim();
    const result = await runAtomCommand(
      appAtomRegistry,
      authEnvironment.createPairingCredential,
      { environmentId, input: { ...(trimmed ? { label: trimmed } : {}), scopes: selected } },
      { reportFailure: false },
    );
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
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Failed to create pairing URL.")),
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
