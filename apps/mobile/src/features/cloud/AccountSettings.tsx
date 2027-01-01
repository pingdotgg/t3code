import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type {
  CabriCodeAccountSession,
  CabriCodeActiveOrgState,
  CabriCodeOrgRole,
} from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { cabricodeAccount, runAccountCommand, useRequest } from "./cabricodeAccount";
import { inviteMember } from "./cabricodeAuth";
import { configuredHostedAppUrl } from "./publicConfig";
import { ProviderCredentialSettings } from "./ProviderCredentialSettings";
import { TwoFactorSettings } from "./TwoFactorSettings";

const ROLES: ReadonlyArray<{
  readonly value: Exclude<CabriCodeOrgRole, "owner">;
  readonly label: string;
}> = [
  { value: "member", label: msg("Member") },
  { value: "admin", label: msg("Admin") },
  { value: "viewer", label: msg("Viewer") },
];

export function InviteMemberView(props: {
  readonly organization: CabriCodeActiveOrgState["organizations"][number];
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { organization } = props;
  const { pending, problem, run } = useRequest();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState(ROLES[0]!.value);
  const [invited, setInvited] = useState<{ readonly email: string; readonly url: string } | null>(
    null,
  );
  const submit = () => {
    if (email.trim() === "") return;
    void run(async () => {
      setInvited(null);
      const created = await inviteMember(organization.id, { email: email.trim(), role });
      setInvited({
        email: created.invitation.email,
        url: new URL(created.invitePath, configuredHostedAppUrl() ?? "").toString(),
      });
      setEmail("");
    });
  };

  return (
    <SheetFormScrollView>
      <View className="gap-3">
        <Text accessibilityRole="header" className="text-lg font-t3-bold">
          {gt`Invite to ${{ organization: organization.name }}`}
        </Text>
        <Text className="text-sm text-foreground-muted">
          {gt`Creates a link for one person, valid for 7 days. Send it to them yourself.`}
        </Text>
        <FormField
          label={gt`Email`}
          accessibilityLabel={gt`Email address to invite`}
          placeholder={gt`Email`}
          value={email}
          onChangeText={setEmail}
          editable={!pending}
          keyboardType="email-address"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect={false}
          returnKeyType="done"
          onSubmitEditing={submit}
        />
      </View>
      <ListSection title={gt`Role`} separated>
        {ROLES.map(({ value, label }) => (
          <ListChoiceRow
            key={value}
            label={m(label)}
            selected={value === role}
            disabled={pending}
            onPress={() => setRole(value)}
          />
        ))}
      </ListSection>
      {invited ? (
        <ListSection
          title={gt`Invitation link`}
          footer={gt`Only ${{ email: invited.email }} can use this link.`}
        >
          <ListActionRow
            icon="link"
            label={gt`Copy invitation link`}
            description={invited.url}
            onPress={() => copyTextWithHaptic(invited.url, { target: "invitation link" })}
          />
        </ListSection>
      ) : null}
      <View className="gap-3">
        {problem ? <ErrorBanner message={problem} /> : null}
        <Button
          label={gt`Create invite link`}
          tone="primary"
          fullWidth
          disabled={email.trim() === ""}
          loading={pending}
          onPress={submit}
        />
        <Button label={gt`Back`} tone="text" fullWidth disabled={pending} onPress={props.onBack} />
      </View>
    </SheetFormScrollView>
  );
}

export function AccountSecurityView(props: { readonly onBack: () => void }) {
  const gt = useGT();
  return (
    <SheetFormScrollView>
      <ChangePasswordForm />
      <TwoFactorSettings />
      <ProviderCredentialSettings />
      <ActiveSessions />
      <Button label={gt`Back`} tone="text" fullWidth onPress={props.onBack} />
    </SheetFormScrollView>
  );
}

const MIN_PASSWORD_LENGTH = 8;

function ChangePasswordForm() {
  const gt = useGT();
  const { pending, problem, run } = useRequest();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const newPasswordInput = useRef<TextInputInstance>(null);
  const ready = currentPassword !== "" && newPassword.length >= MIN_PASSWORD_LENGTH;
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      await runAccountCommand(cabricodeAccount.changePassword, { currentPassword, newPassword });
      setCurrentPassword("");
      setNewPassword("");
      Dialog.alert(
        gt`Password changed`,
        gt`Your other sessions were signed out and your API keys were revoked.`,
      );
    });
  };

  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold">
        {gt`Change password`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {gt`Changing it signs out your other sessions and revokes all your API keys.`}
      </Text>
      <FormField
        label={gt`Current password`}
        accessibilityLabel={gt`Current password`}
        placeholder={gt`Current password`}
        value={currentPassword}
        onChangeText={setCurrentPassword}
        editable={!pending}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="current-password"
        autoCorrect={false}
        textContentType="password"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => newPasswordInput.current?.focus()}
      />
      <FormField
        ref={newPasswordInput}
        label={gt`New password (at least 8 characters)`}
        accessibilityLabel={gt`New password (at least 8 characters)`}
        placeholder={gt`New password (at least 8 characters)`}
        value={newPassword}
        onChangeText={setNewPassword}
        editable={!pending}
        maxLength={128}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="new-password"
        autoCorrect={false}
        textContentType="newPassword"
        returnKeyType="done"
        onSubmitEditing={submit}
      />
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Change password`}
        tone="primary"
        fullWidth
        disabled={!ready}
        loading={pending}
        onPress={submit}
      />
    </View>
  );
}

function ActiveSessions() {
  const gt = useGT();
  const sessions = useAtomValue(cabricodeAccount.sessionsAtom);
  const refresh = useAtomRefresh(cabricodeAccount.sessionsAtom);
  const loaded = Option.getOrNull(AsyncResult.value(sessions));
  const failed = AsyncResult.isFailure(sessions) && !sessions.waiting;
  return (
    <ListSection
      title={gt`Active sessions`}
      footer={gt`Revoking a session signs it out of the web, mobile and CLI at once. API keys, and CLIs signed in with a device code, belong to your account. They work until you change your password or an administrator revokes them.`}
      separated
    >
      {loaded?.map((session) => (
        <SessionRow key={session.id} session={session} />
      ))}
      {failed ? (
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Try again`}
          description={gt`Could not load your sessions.`}
          onPress={refresh}
        />
      ) : loaded === null ? (
        <ListRowLayout label={gt`Loading…`} disabled />
      ) : null}
    </ListSection>
  );
}

function SessionRow({ session }: { readonly session: CabriCodeAccountSession }) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const { pending, problem, run } = useRequest();
  const device = session.userAgent || gt`Unknown device`;
  const time = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(
      new Date(iso),
    );
  return (
    <ListRowLayout
      label={device}
      description={[
        session.current ? gt`This device` : null,
        session.ipAddress,
        gt`Last used ${{ date: time(session.updatedAt) }}`,
        gt`Signed in ${{ date: time(session.createdAt) }}`,
      ]
        .filter(Boolean)
        .join(" · ")}
      problem={problem ?? undefined}
      accessory={
        // Signing out ends this one.
        session.current ? null : (
          <Button
            label={gt`Revoke`}
            accessibilityLabel={gt`Revoke the session on ${{ device }}`}
            tone="danger"
            size="compact"
            loading={pending}
            onPress={() =>
              void run(() => runAccountCommand(cabricodeAccount.revokeSession, session.id))
            }
          />
        )
      }
    />
  );
}
