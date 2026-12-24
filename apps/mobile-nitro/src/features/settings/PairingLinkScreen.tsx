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
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type AuthAccessSnapshot,
  AuthAccessWriteScope,
  type AuthGrantScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AUTH_SCOPE_OPTIONS } from "@t3tools/shared/authScopeOptions";
import * as DateTime from "effect/DateTime";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Image, View } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { useEffect, useMemo, useRef, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import { copyText } from "../../platform/native.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { authEnvironment } from "../../state/auth.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { dismissKeyboard, rasterizeSvg, shareUrl } from "../../ui/uikit.ts";
import {
  ActionRow,
  ChoiceRow,
  FieldRow,
  Note,
  SettingsPage,
  TextBlock,
  ToggleRow,
} from "./controls.tsx";
import { useEnvironmentAccess, usePairingShareOptions } from "./environmentAccess.ts";

/** Lives only in this page's state: the credential is gone once the page loses focus. */
interface CreatedLink {
  readonly id: string;
  readonly credential: string;
  readonly expiresAt: string;
  /** See `createdPairingLinkEnded`. */
  readonly staleSnapshot: AuthAccessSnapshot | null;
}

/** Creates a pairing link, then shows it here and nowhere else. */
export function PairingLinkScreen() {
  const m = useMessages();
  const { environmentId } = useRoute().params as SettingsRoutes["PairingLink"];
  const navigation = useNavigation();
  const [created, setCreated] = useState<CreatedLink | null>(null);
  const [ended, setEnded] = useState(false);
  const [scrollTo, setScrollTo] = useState<{ readonly key: "label" } | null>(null);
  // A link that arrives after the page was left belongs to nobody on screen, so it is dropped.
  const visit = useRef(0);
  useEffect(
    () =>
      navigation.addListener("blur", () => {
        visit.current += 1;
        setCreated(null);
      }),
    [navigation],
  );
  const form = usePairingLinkForm({
    environmentId,
    visit,
    onCreated: (link) => {
      setEnded(false);
      setCreated(link);
    },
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
          <SharePairingLink
            key={created.id}
            environmentId={environmentId}
            created={created}
            onEnded={() => {
              setCreated(null);
              setEnded(true);
            }}
          />
        </SettingsPage>
      ) : form.unavailable !== null ? (
        <SettingsPage key="unavailable">
          <Note>{form.unavailable}</Note>
        </SettingsPage>
      ) : (
        <SettingsPage key="form" lazy scrollTo={scrollTo}>
          {ended ? (
            <Note key="ended">{m(msg("That link was used, revoked or has expired."))}</Note>
          ) : null}
          {/* Sections stay direct children: `scrollTo` finds them by key. */}
          <GroupedSection
            key="label"
            problem={form.error ?? undefined}
            footer={m(
              msg(
                "Generate a one-time link that another device can use to pair with this backend as an authorized client.",
              ),
            )}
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
              ({ scope, title, description }) => {
                const on = selected.includes(scope);
                const warning = on ? pairingScopeWarning(scope, m) : null;
                return (
                  <ToggleRow
                    key={scope}
                    title={m(title)}
                    description={[m(description), warning].filter(Boolean).join("\n")}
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
  visit,
  onCreated,
  onFailed,
}: {
  readonly environmentId: EnvironmentId;
  readonly visit: { readonly current: number };
  readonly onCreated: (link: CreatedLink) => void;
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
    const startedOn = visit.current;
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

function SharePairingLink({
  environmentId,
  created,
  onEnded,
}: {
  readonly environmentId: EnvironmentId;
  readonly created: CreatedLink;
  readonly onEnded: () => void;
}) {
  const m = useMessages();
  const { canRead, snapshot, error } = useEnvironmentAccess(environmentId);
  const options = usePairingShareOptions(environmentId, created.credential);
  const [optionId, setOptionId] = useState<string | null>(null);
  const option = selectPairingShareOption(options, optionId, null);
  const nowMs = toServerClock(environmentId, useSecondClock(true));
  const hasEnded = createdPairingLinkEnded(created, snapshot, nowMs);
  // Drops the credential when the server or the clock ends the link.
  useEffect(() => {
    if (hasEnded) onEnded();
  }, [hasEnded, onEnded]);
  if (hasEnded) return null;

  return (
    <>
      {option === null ? (
        <GroupedSection>
          <TextBlock
            lines={[
              m(
                msg(
                  "No address that another device could use is known for this environment, so there is no link to share. Copy the code and enter it on the other device with an address where it reaches this machine.",
                ),
              ),
            ]}
          />
        </GroupedSection>
      ) : (
        <>
          <PairingQrCode url={option.url} />
          {options.length > 1 ? (
            <GroupedSection title={m(msg("Reach this machine via"))} separated>
              {options.map((candidate) => (
                <ChoiceRow
                  key={candidate.id}
                  title={candidate.label}
                  description={candidate.detail}
                  selected={candidate.id === option.id}
                  onPress={() => setOptionId(candidate.id)}
                />
              ))}
            </GroupedSection>
          ) : (
            <Note>{option.detail}</Note>
          )}
        </>
      )}
      {canRead && error === null ? null : (
        <Note>
          {option === null
            ? m(
                msg(
                  "This connection cannot see when the code is used or revoked, so it may already have stopped working.",
                ),
              )
            : m(
                msg(
                  "This connection cannot see when the link is used or revoked, so it may already have stopped working.",
                ),
              )}
        </Note>
      )}
      <GroupedSection
        separated
        title={formatExpiresInLabel(created.expiresAt, nowMs, m)}
        footer={
          option === null
            ? m(
                msg(
                  "Anyone with this code can connect. It works once and is not shown again after you leave this page.",
                ),
              )
            : m(
                msg(
                  "Anyone with this link can connect. It works once and is not shown again after you leave this page.",
                ),
              )
        }
      >
        {option === null ? null : (
          <ActionRow
            icon="doc.on.doc"
            title={m(msg("Copy link"))}
            onPress={() => copyText(option.url)}
          />
        )}
        {option === null ? null : (
          <ActionRow
            icon="square.and.arrow.up"
            title={m(msg({ context: "verb, opens the system share sheet" })`Share link`)}
            onPress={() => shareUrl(option.url)}
          />
        )}
        <ActionRow
          icon="doc.on.doc"
          title={option === null ? m(msg("Copy code")) : m(msg("Copy code only"))}
          onPress={() => copyText(created.credential)}
        />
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
      layout={{ alignSelf: "center", padding: 8, overflow: "hidden" }}
      style={{ background: "#ffffff", cornerRadius: 16 }}
    >
      <Image image={loader} layout={{ width: QR_SIZE, height: QR_SIZE }} />
    </View>
  );
}
