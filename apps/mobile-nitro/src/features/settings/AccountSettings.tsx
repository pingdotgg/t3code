import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, errorI18nMessage } from "@t3tools/client-runtime/errors";
import {
  newProviderCredentialDraft,
  PROVIDER_CREDENTIAL_KINDS,
  PROVIDER_CREDENTIAL_PRESETS,
  providerCredentialName,
  readProviderCredentialDraft,
  replacedProviderCredential,
} from "@t3tools/client-runtime/state/cabricodeAccount";
import { sharedThreadErrorMessage } from "@t3tools/client-runtime/state/cabricodeSharedThreads";
import type {
  CabriCodeAccountProviderCredential,
  CabriCodeAccountSession,
  CabriCodeActiveOrgState,
  CabriCodeOrgRole,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { HOSTED_APP_URL } from "../../cloud/config.ts";
import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import {
  cabricodeAccount,
  changeConnectOrganization,
  inviteMember,
  runAccountCommand,
} from "../../state/cloud.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import {
  chooseOption,
  confirmAlert,
  prompt,
  promptSecret,
  promptSecrets,
  showAlert,
} from "../../ui/uikit.ts";
import { ProfileButtonRow, ProfileCell, ProfileRow, ProfileSectionHeader } from "./ProfileRows.tsx";

type Organization = CabriCodeActiveOrgState["organizations"][number];

const ROLES: ReadonlyArray<{
  readonly value: Exclude<CabriCodeOrgRole, "owner">;
  readonly label: string;
}> = [
  { value: "member", label: msg("Member") },
  { value: "admin", label: msg("Admin") },
  { value: "viewer", label: msg("Viewer") },
];

const ok = () => ({ title: mNow(msg("OK")), style: "cancel" as const });

/** Runs one request at a time and says in an alert why it failed. */
function useAccountRequest() {
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const run = async (failureTitle: string, request: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    try {
      await request();
    } catch (error) {
      void showAlert(
        failureTitle,
        (errorI18nMessage(error) === undefined ? null : errorDisplayMessage(error)) ??
          sharedThreadErrorMessage(error, mNow),
        [ok()],
      );
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  return { pending, run };
}

async function invite(organization: Organization): Promise<void> {
  const email = (
    await prompt({
      title: mNow(msg`Invite to ${{ organization: organization.name }}`),
      message: mNow(
        msg("Creates a link for one person, valid for 7 days. Send it to them yourself."),
      ),
      placeholder: mNow(msg("Email")),
      initialValue: "",
      confirmText: mNow(msg("Continue")),
    })
  )?.trim();
  if (!email) return;
  const role =
    ROLES[
      await chooseOption(
        mNow(msg("Role")),
        ROLES.map(({ label }) => ({ title: mNow(label), selected: false })),
      )
    ];
  if (role === undefined) return;
  const created = await inviteMember(organization.id, { email, role: role.value });
  const url = new URL(created.invitePath, HOSTED_APP_URL).toString();
  const choice = await showAlert(
    mNow(msg("Invitation link")),
    `${mNow(msg`Only ${{ email: created.invitation.email }} can use this link.`)}\n\n${url}`,
    [{ title: mNow(msg("Copy invitation link")) }, ok()],
  );
  if (choice === 0) copyText(url);
}

/** The organizations this account is in, and what it may do in the active one. */
export function AccountOrganizations() {
  const theme = useTheme();
  const m = useMessages();
  const state = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)));
  const { pending, run } = useAccountRequest();
  if (state === null || state.organizations.length === 0) return null;
  const active = state.organizations.find(({ id }) => id === state.activeOrganizationId);

  const switchTo = ({ id }: Organization) =>
    void run(mNow(msg("Could not switch organization")), () =>
      changeConnectOrganization(() => runAccountCommand(cabricodeAccount.setActiveOrg, id)),
    );
  const leave = async ({ id, name }: Organization) => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Leave ${{ organization: name }}?`),
      message: mNow(
        msg`Machines you linked in this organization go offline in ${{ product: "CabriCode Cloud" }} until you link them again. You need a new invitation to come back.`,
      ),
      confirmTitle: mNow(msg("Leave organization")),
      destructive: true,
    });
    if (!confirmed) return;
    await run(mNow(msg("Could not leave the organization")), () =>
      changeConnectOrganization(() => runAccountCommand(cabricodeAccount.leaveOrg, id)),
    );
  };

  return (
    <View>
      <ProfileSectionHeader>{m(msg("Organizations"))}</ProfileSectionHeader>
      {state.organizations.map((organization) => {
        const { id, name, suspendedAt } = organization;
        const selectable = !pending && suspendedAt === null && id !== active?.id;
        return (
          <Pressable
            key={id}
            onPress={() => {
              if (selectable) switchTo(organization);
            }}
            accessibilityTitle={
              id === active?.id ? m(msg`${{ organization: name }}, active`) : name
            }
            style={{ opacity: pending || suspendedAt !== null ? 0.5 : 1 }}
          >
            <ProfileCell>
              <View layout={{ flex: 1, gap: 2 }}>
                <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
                  {name}
                </Text>
                {suspendedAt === null ? null : (
                  <Text fontSize={14} color={theme.muted}>
                    {m(msg("Suspended"))}
                  </Text>
                )}
              </View>
              {id === active?.id ? (
                <Icon name="checkmark" size={18} color={theme.foreground} />
              ) : null}
            </ProfileCell>
          </Pressable>
        );
      })}
      {/* The server decides for itself; this only hides an action it would refuse. */}
      {active?.role === "owner" || active?.role === "admin" ? (
        <ProfileButtonRow
          label={m(msg("Invite member"))}
          disabled={pending}
          onPress={() =>
            void run(mNow(msg("Could not create the invitation")), () => invite(active))
          }
        />
      ) : null}
      {active ? (
        <ProfileButtonRow
          label={m(msg`Leave ${{ organization: active.name }}`)}
          destructive
          disabled={pending}
          onPress={() => void leave(active)}
        />
      ) : null}
    </View>
  );
}

const MIN_PASSWORD_LENGTH = 8;

async function changePassword(): Promise<void> {
  const current = mNow(msg("Current password"));
  const next = mNow(msg("New password (at least 8 characters)"));
  const values = await promptSecrets({
    title: mNow(msg("Change password")),
    message: mNow(msg("Changing it signs out your other sessions and revokes all your API keys.")),
    fields: [
      { label: current, placeholder: current, secure: true },
      { label: next, placeholder: next, secure: true },
    ],
    confirmText: mNow(msg("Change password")),
  });
  if (values === undefined) return;
  const [currentPassword = "", newPassword = ""] = values;
  if (currentPassword === "" || newPassword.length < MIN_PASSWORD_LENGTH) {
    await showAlert(
      mNow(msg("Password not changed")),
      mNow(msg("Enter your current password and a new one of at least 8 characters.")),
      [ok()],
    );
    return;
  }
  await runAccountCommand(cabricodeAccount.changePassword, { currentPassword, newPassword });
  await showAlert(
    mNow(msg("Password changed")),
    mNow(msg("Your other sessions were signed out and your API keys were revoked.")),
    [ok()],
  );
}

const codePrompt = async (message: string, withPassword: boolean) => {
  const password = mNow(msg("Current password"));
  const code = mNow(msg("Authentication code"));
  const values = await promptSecrets({
    title: mNow(msg("Two-factor authentication")),
    message,
    fields: [
      ...(withPassword ? [{ label: password, placeholder: password, secure: true }] : []),
      { label: code, placeholder: code, secure: false },
    ],
    confirmText: mNow(msg("Continue")),
  });
  return values && { currentPassword: values[0] ?? "", code: values.at(-1) ?? "" };
};

async function showBackupCodes(backupCodes: ReadonlyArray<string>): Promise<void> {
  const codes = backupCodes.join("\n");
  const choice = await showAlert(
    mNow(msg("Save your backup codes")),
    `${mNow(
      msg(
        "Each one signs you in once if you lose your authenticator app. They are not shown again, so keep them somewhere safe, such as a password manager.",
      ),
    )}\n\n${codes}`,
    [{ title: mNow(msg("Copy codes")) }, { title: mNow(msg("I saved them")), style: "cancel" }],
  );
  if (choice === 0) copyText(codes);
}

async function setupTwoFactor(): Promise<void> {
  const password = await promptSecret({
    title: mNow(msg("Two-factor authentication")),
    message: mNow(msg("Enter your password to set up an authenticator app.")),
    placeholder: mNow(msg("Current password")),
    confirmText: mNow(msg("Continue")),
  });
  if (!password) return;
  const { secret, otpauthUri } = await runAccountCommand(cabricodeAccount.setupMfa, password);
  const choice = await showAlert(
    mNow(msg("Two-factor authentication")),
    `${mNow(msg("Add this account to your authenticator app, then type the six digits that the app shows."))}\n\n${secret}`,
    [
      { title: mNow(msg("Open in an authenticator app")) },
      { title: mNow(msg("Copy setup key")) },
      { title: mNow(msg("Cancel")), style: "cancel" },
    ],
  );
  if (choice === 0) openUrl(otpauthUri);
  else if (choice === 1) copyText(secret);
  else return;
  // Waits here while the person is in the other app.
  const entered = await codePrompt(mNow(msg("Type the six digits that the app shows.")), false);
  if (entered === undefined) return;
  const { backupCodes } = await runAccountCommand(cabricodeAccount.verifyMfa, entered.code);
  await showBackupCodes(backupCodes);
}

async function renewBackupCodes(): Promise<void> {
  const entered = await codePrompt(mNow(msg("The backup codes you have now stop working.")), false);
  if (entered === undefined) return;
  const { backupCodes } = await runAccountCommand(
    cabricodeAccount.regenerateBackupCodes,
    entered.code,
  );
  await showBackupCodes(backupCodes);
}

async function disableTwoFactor(): Promise<void> {
  const entered = await codePrompt(
    mNow(msg("Enter your password, and a code from your authenticator app or a backup code.")),
    true,
  );
  if (entered !== undefined) await runAccountCommand(cabricodeAccount.disableMfa, entered);
}

function TwoFactor() {
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const result = useAtomValue(cabricodeAccount.mfaStatusAtom);
  const refresh = useAtomRefresh(cabricodeAccount.mfaStatusAtom);
  const status = Option.getOrNull(AsyncResult.value(result));
  if (status === null) {
    return AsyncResult.isFailure(result) && !result.waiting ? (
      <Pressable onPress={refresh}>
        <ProfileRow
          title={m(msg("Try again"))}
          subtitle={m(msg("Could not load your two-factor settings."))}
        />
      </Pressable>
    ) : null;
  }
  const orgs = status.requiredByOrgs.join(", ");
  const change = (request: () => Promise<void>) =>
    void run(mNow(msg("Could not change two-factor authentication")), request);
  return (
    <View>
      <ProfileRow
        title={m(msg("Two-factor authentication"))}
        subtitle={
          status.enabled
            ? m(msg`Unused backup codes: ${{ count: status.remainingBackupCodes }}`)
            : orgs === ""
              ? m(msg("Off"))
              : m(msg`Required for people who sign in with a password by: ${{ orgs }}.`)
        }
      />
      {status.enabled ? (
        <>
          <ProfileButtonRow
            label={m(msg("New backup codes"))}
            disabled={pending}
            onPress={() => change(renewBackupCodes)}
          />
          <ProfileButtonRow
            label={m(msg("Turn off two-factor authentication"))}
            destructive
            disabled={pending}
            onPress={() => change(disableTwoFactor)}
          />
        </>
      ) : (
        <ProfileButtonRow
          label={m(msg("Set up two-factor authentication"))}
          disabled={pending}
          onPress={() => change(setupTwoFactor)}
        />
      )}
    </View>
  );
}

async function addProviderCredential(
  saved: ReadonlyArray<CabriCodeAccountProviderCredential>,
): Promise<void> {
  const provider =
    PROVIDER_CREDENTIAL_KINDS[
      await chooseOption(
        mNow(msg("Provider")),
        PROVIDER_CREDENTIAL_KINDS.map((kind) => ({
          title: providerCredentialName(kind, mNow),
          selected: false,
        })),
      )
    ];
  if (provider === undefined) return;
  const draft = newProviderCredentialDraft(provider, saved);
  const title = providerCredentialName(provider, mNow);
  const envVarName =
    PROVIDER_CREDENTIAL_PRESETS[provider].envVarName ??
    (await prompt({
      title,
      placeholder: mNow(msg("Environment variable")),
      initialValue: "",
      confirmText: mNow(msg("Continue")),
    }));
  if (!envVarName) return;
  const replaced = replacedProviderCredential(saved, { envVarName });
  const label = await prompt({
    title,
    message: mNow(msg("Label")),
    placeholder: mNow(msg("Label")),
    initialValue: replaced?.label ?? draft.label,
    confirmText: mNow(msg("Continue")),
  });
  if (!label) return;
  const secret = await promptSecret({
    title,
    message: replaced
      ? mNow(msg`This replaces the key you saved as ${{ label: replaced.label }}.`)
      : mNow(msg("The key is never shown again after you save it.")),
    placeholder: mNow(msg("Key")),
    confirmText: replaced ? mNow(msg("Replace key")) : mNow(msg("Save key")),
  });
  if (!secret) return;
  await runAccountCommand(
    cabricodeAccount.saveProviderCredential,
    readProviderCredentialDraft({ provider, label, envVarName, secret }, mNow),
  );
}

function ProviderCredentials() {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const result = useAtomValue(cabricodeAccount.providerCredentialsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.providerCredentialsAtom);
  const saved = Option.getOrNull(AsyncResult.value(result));
  const failed = AsyncResult.isFailure(result) && !result.waiting;
  return (
    <View>
      <ProfileSectionHeader>{m(msg("AI provider keys"))}</ProfileSectionHeader>
      {saved?.map((credential) => (
        <ProviderCredentialRow key={credential.id} credential={credential} />
      ))}
      {failed ? (
        <Pressable onPress={refresh}>
          <ProfileRow
            title={m(msg("Try again"))}
            subtitle={m(msg("Could not load your AI provider keys."))}
          />
        </Pressable>
      ) : null}
      {saved !== null ? (
        <ProfileButtonRow
          label={m(msg("Add or replace key"))}
          disabled={pending}
          onPress={() =>
            void run(mNow(msg("Could not save the key")), () => addProviderCredential(saved))
          }
        />
      ) : failed ? null : (
        <ProfileCell>
          <Text fontSize={16} color={theme.muted}>
            {m(msg("Loading…"))}
          </Text>
        </ProfileCell>
      )}
      <ProfileCell>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {m(
            msg`Keys are encrypted on your ${{ product: "CabriCode Cloud" }} account and never shown again after you save them. Sandboxes you launch get them automatically when their template permits it.`,
          )}
        </Text>
      </ProfileCell>
    </View>
  );
}

function ProviderCredentialRow(props: { readonly credential: CabriCodeAccountProviderCredential }) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const { id, provider, label, envVarName, secretHint } = props.credential;
  const remove = async () => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Delete the key ${{ label }}?`),
      message: mNow(
        msg(
          "Sandboxes you launch from now on no longer get it. To use it again, you need the key itself.",
        ),
      ),
      confirmTitle: mNow(msg("Delete key")),
      destructive: true,
    });
    if (confirmed) await runAccountCommand(cabricodeAccount.deleteProviderCredential, id);
  };
  return (
    <ProfileRow
      title={label}
      subtitle={[providerCredentialName(provider, m), envVarName, secretHint].join(" · ")}
      accessory={
        <Pressable
          onPress={() => {
            if (!pending) void run(mNow(msg("Could not delete the key")), remove);
          }}
          accessibilityTitle={m(msg`Delete the key ${{ label }}`)}
          layout={{ minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}
          style={{ opacity: pending ? 0.5 : 1 }}
        >
          <Text fontSize={16} color={theme.danger}>
            {m(msg({ context: "verb, deletes a saved key" })`Delete`)}
          </Text>
        </Pressable>
      }
    />
  );
}

/** The password, two-factor authentication, AI provider keys, and every device signed in to this account. */
export function AccountSecurity() {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const sessions = useAtomValue(cabricodeAccount.sessionsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.sessionsAtom);
  const loaded = Option.getOrNull(AsyncResult.value(sessions));
  const failed = AsyncResult.isFailure(sessions) && !sessions.waiting;

  return (
    <View>
      <ProfileSectionHeader>{m(msg("Password and sessions"))}</ProfileSectionHeader>
      <ProfileButtonRow
        label={m(msg("Change password"))}
        disabled={pending}
        onPress={() => void run(mNow(msg("Could not change the password")), changePassword)}
      />
      <TwoFactor />
      {loaded?.map((session) => (
        <SessionRow key={session.id} session={session} />
      ))}
      {failed ? (
        <Pressable onPress={refresh}>
          <ProfileRow
            title={m(msg("Try again"))}
            subtitle={m(msg("Could not load your sessions."))}
          />
        </Pressable>
      ) : loaded === null ? (
        <ProfileCell>
          <Text fontSize={16} color={theme.muted}>
            {m(msg("Loading…"))}
          </Text>
        </ProfileCell>
      ) : null}
      <ProfileCell>
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {m(
            msg(
              "Revoking a session signs it out of the web, mobile and CLI at once. API keys, and CLIs signed in with a device code, belong to your account. They work until you change your password or an administrator revokes them.",
            ),
          )}
        </Text>
      </ProfileCell>
      <ProviderCredentials />
    </View>
  );
}

const sessionTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function SessionRow({ session }: { readonly session: CabriCodeAccountSession }) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, run } = useAccountRequest();
  const device = session.userAgent || m(msg("Unknown device"));
  return (
    <ProfileCell>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={2}>
          {device}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {[
            session.current ? m(msg("This device")) : null,
            session.ipAddress,
            m(msg`Last used ${{ date: sessionTime.format(new Date(session.updatedAt)) }}`),
            m(msg`Signed in ${{ date: sessionTime.format(new Date(session.createdAt)) }}`),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      {/* Signing out ends this one. */}
      {session.current ? null : (
        <Pressable
          accessibilityTitle={m(msg`Revoke the session on ${{ device }}`)}
          onPress={() =>
            void run(mNow(msg("Could not revoke the session")), () =>
              runAccountCommand(cabricodeAccount.revokeSession, session.id),
            )
          }
          layout={{ minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}
          style={{ opacity: pending ? 0.5 : 1 }}
        >
          <Text fontSize={16} color={theme.danger}>
            {m(msg("Revoke"))}
          </Text>
        </Pressable>
      )}
    </ProfileCell>
  );
}
