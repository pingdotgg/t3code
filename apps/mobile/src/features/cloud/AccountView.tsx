import { useAtomValue } from "@effect/atom-react";
import { parseInvitationId } from "@t3tools/client-runtime/relay";
import type { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { type TextInputInstance, View } from "react-native";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { FormField } from "../../components/ui/FormSection";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListSection } from "../../components/ui/ListSection";
import { AppText as Text } from "../../components/ui/AppText";
import { SheetFormScrollView } from "../../components/ui/SheetFormScrollView";
import { AccountSecurityView, InviteMemberView } from "./AccountSettings";
import {
  cabricodeAccount,
  runAccountCommand,
  useFailureMessage,
  useRequest,
} from "./cabricodeAccount";
import {
  acceptInvitation,
  authenticateInvitee,
  completeMfa,
  isWrongMfaCode,
  previewInvitation,
  signIn,
  signInWithProvider,
  useAuth,
  useUser,
} from "./cabricodeAuth";
import { changeOrganization, signOutOfCloud } from "./cloudAccountService";
import { MfaCodeField } from "./TwoFactorSettings";
import { ProfileButtonRow, ProfileRow, ProfileSectionHeader } from "./ProfileRows";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

/** Sign-in or the profile. Signing in or out finishes its job, so it closes. */
export function AccountView(props: { readonly onClose: () => void }) {
  const { isLoaded, isSignedIn } = useAuth();
  // Fixed once the session loads, so signing out closes the profile instead of flashing the
  // sign-in form, and signing in closes before onboarding presents its own sheet.
  const [shownSignedIn, setShownSignedIn] = useState<boolean | null>(null);
  if (isLoaded && shownSignedIn === null) setShownSignedIn(isSignedIn === true);
  const { onClose } = props;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- closes the sheet when the auth store reports a sign-in or sign-out, which can also happen elsewhere
  useEffect(() => {
    if (shownSignedIn !== null && isLoaded && (isSignedIn === true) !== shownSignedIn) onClose();
  }, [isLoaded, isSignedIn, onClose, shownSignedIn]);

  if (shownSignedIn === null) return null;
  return shownSignedIn ? <SignedInView /> : <SignedOutView />;
}

function useActiveOrganizations() {
  const state = Option.getOrNull(AsyncResult.value(useAtomValue(cabricodeAccount.activeOrgAtom)));
  return {
    organizations: state?.organizations ?? [],
    active: state?.organizations.find(({ id }) => id === state.activeOrganizationId) ?? null,
  };
}

function SignedInView() {
  const [mode, setMode] = useState<"profile" | "invite" | "security">("profile");
  const { active } = useActiveOrganizations();
  const showProfile = () => setMode("profile");
  if (mode === "security") return <AccountSecurityView onBack={showProfile} />;
  if (mode === "invite" && active) {
    return <InviteMemberView key={active.id} organization={active} onBack={showProfile} />;
  }
  return (
    <T3ConnectProfilePage
      header={
        <ProfileHeader onInvite={() => setMode("invite")} onSecurity={() => setMode("security")} />
      }
    />
  );
}

function ProfileHeader(props: { readonly onInvite: () => void; readonly onSecurity: () => void }) {
  const gt = useGT();
  const failureMessage = useFailureMessage();
  const { user } = useUser();
  const { organizations, active } = useActiveOrganizations();
  const [pending, setPending] = useState(false);

  const run = (title: string, request: () => Promise<unknown>) => {
    setPending(true);
    void request()
      .catch((error: unknown) => Dialog.alert(title, failureMessage(error)))
      .finally(() => setPending(false));
  };

  return (
    <>
      <ProfileSectionHeader>{gt`Account`}</ProfileSectionHeader>
      {user ? <ProfileRow title={user.email} subtitle={user.name} /> : null}
      <ProfileButtonRow
        label={gt`Password and sessions`}
        disabled={pending}
        onPress={props.onSecurity}
      />
      <ProfileButtonRow
        label={gt`Sign out`}
        destructive
        disabled={pending}
        onPress={() =>
          void Dialog.confirm({
            title: gt`Sign out?`,
            message: gt`Servers reached through this account are removed from this device.`,
            confirmText: gt`Sign out`,
            destructive: true,
            onConfirm: () => run(gt`Could not sign out`, signOutOfCloud),
          })
        }
      />
      {organizations.length ? (
        <>
          <ProfileSectionHeader>{gt`Organizations`}</ProfileSectionHeader>
          <View className="px-2 pt-2">
            <ListSection separated>
              {organizations.map(({ id, name, suspendedAt }) => (
                <ListChoiceRow
                  key={id}
                  label={name}
                  {...(suspendedAt === null ? {} : { description: gt`Suspended` })}
                  selected={id === active?.id}
                  disabled={pending || suspendedAt !== null}
                  onPress={() => {
                    if (id === active?.id) return;
                    run(gt`Could not switch organization`, () =>
                      changeOrganization(() =>
                        runAccountCommand(cabricodeAccount.setActiveOrg, id),
                      ),
                    );
                  }}
                />
              ))}
            </ListSection>
          </View>
          {/* The server decides for itself; this only hides a form it would refuse. */}
          {active?.role === "owner" || active?.role === "admin" ? (
            <ProfileButtonRow
              label={gt`Invite member`}
              disabled={pending}
              onPress={props.onInvite}
            />
          ) : null}
          {active ? (
            <ProfileButtonRow
              label={gt`Leave ${{ organization: active.name }}`}
              destructive
              disabled={pending}
              onPress={() =>
                void Dialog.confirm({
                  title: gt`Leave ${{ organization: active.name }}?`,
                  message: gt`Machines you linked in this organization go offline in ${{ product: "CabriCode Cloud" }} until you link them again. You need a new invitation to come back.`,
                  confirmText: gt`Leave organization`,
                  destructive: true,
                  onConfirm: () =>
                    run(gt`Could not leave the organization`, () =>
                      changeOrganization(() =>
                        runAccountCommand(cabricodeAccount.leaveOrg, active.id),
                      ),
                    ),
                })
              }
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function SignedOutView() {
  const [mode, setMode] = useState<"sign-in" | "invitation">("sign-in");
  return (
    <SheetFormScrollView>
      {mode === "sign-in" ? (
        <SignInForm onInvitation={() => setMode("invitation")} />
      ) : (
        <InvitationForm onSignIn={() => setMode("sign-in")} />
      )}
    </SheetFormScrollView>
  );
}

function SignInForm(props: { readonly onInvitation: () => void }) {
  const gt = useGT();
  const { pending, problem, run } = useRequest();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const passwordInput = useRef<TextInputInstance>(null);
  const ready = email.trim() !== "" && password !== "";
  const submit = () => {
    if (!ready) return;
    void run(async () => setChallenge(await signIn.email({ email: email.trim(), password })));
  };

  if (challenge !== null) {
    return <MfaForm challenge={challenge} onBack={() => setChallenge(null)} />;
  }
  return (
    <View className="gap-3">
      <FormField
        label={gt`Email`}
        accessibilityLabel={gt`Email`}
        placeholder={gt`Email`}
        value={email}
        onChangeText={setEmail}
        editable={!pending}
        keyboardType="email-address"
        autoCapitalize="none"
        autoComplete="username"
        autoCorrect={false}
        textContentType="username"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => passwordInput.current?.focus()}
      />
      <FormField
        ref={passwordInput}
        label={gt`Password`}
        accessibilityLabel={gt`Password`}
        placeholder={gt`Password`}
        value={password}
        onChangeText={setPassword}
        editable={!pending}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="current-password"
        autoCorrect={false}
        textContentType="password"
        returnKeyType="go"
        onSubmitEditing={submit}
      />
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Sign in`}
        tone="primary"
        fullWidth
        disabled={!ready}
        loading={pending}
        onPress={submit}
      />
      <ProviderSignInButtons request={{ pending, run }} />
      <Button
        label={gt`I have an invitation`}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onInvitation}
      />
    </View>
  );
}

/** The password was right; the account also wants a code. */
function MfaForm(props: {
  readonly challenge: string;
  readonly onVerified?: () => Promise<void>;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const { pending, problem, run } = useRequest();
  const [code, setCode] = useState("");
  const [ended, setEnded] = useState(false);
  const ready = code.trim().length >= 6 && !ended;
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      try {
        await completeMfa(props.challenge, code);
      } catch (error) {
        setCode("");
        setEnded(!isWrongMfaCode(error));
        throw error;
      }
      await props.onVerified?.();
    });
  };

  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold">
        {gt`Two-factor verification`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {gt`Enter the code from your authenticator app, or one of your backup codes.`}
      </Text>
      <MfaCodeField
        value={code}
        onChange={setCode}
        editable={!pending && !ended}
        onSubmit={submit}
      />
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Verify`}
        tone="primary"
        fullWidth
        disabled={!ready}
        loading={pending}
        onPress={submit}
      />
      <Button label={gt`Back`} tone="text" fullWidth disabled={pending} onPress={props.onBack} />
    </View>
  );
}

function ProviderSignInButtons(props: {
  readonly request: Pick<ReturnType<typeof useRequest>, "pending" | "run">;
}) {
  const gt = useGT();
  // The password still works when this read fails, so there is nothing to report.
  const providers = AsyncResult.getOrElse(
    useAtomValue(cabricodeAccount.ssoProvidersAtom),
    () => [],
  );
  const { pending, run } = props.request;
  return providers.map(({ providerId, displayName }) => (
    <Button
      key={providerId}
      label={gt`Continue with ${{ provider: displayName }}`}
      fullWidth
      disabled={pending}
      onPress={() => void run(() => signInWithProvider(providerId))}
    />
  ));
}

function InvitationForm(props: { readonly onSignIn: () => void }) {
  const [invitation, setInvitation] = useState<CabriCodeInvitationPreview | null>(null);
  return invitation === null ? (
    <InvitationLinkForm onFound={setInvitation} onSignIn={props.onSignIn} />
  ) : (
    <JoinForm invitation={invitation} onBack={() => setInvitation(null)} />
  );
}

function InvitationLinkForm(props: {
  readonly onFound: (invitation: CabriCodeInvitationPreview) => void;
  readonly onSignIn: () => void;
}) {
  const gt = useGT();
  const { pending, problem, run } = useRequest();
  const [link, setLink] = useState("");
  const id = parseInvitationId(link);
  const submit = () => {
    if (id !== null) void run(async () => props.onFound(await previewInvitation(id)));
  };

  return (
    <View className="gap-3">
      <FormField
        label={gt`Invitation link`}
        accessibilityLabel={gt`Invitation link`}
        placeholder={gt`Invitation link`}
        value={link}
        onChangeText={setLink}
        editable={!pending}
        keyboardType="url"
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect={false}
        returnKeyType="next"
        onSubmitEditing={submit}
      />
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Continue`}
        tone="primary"
        fullWidth
        disabled={id === null}
        loading={pending}
        onPress={submit}
      />
      <Button label={gt`Back`} tone="text" fullWidth disabled={pending} onPress={props.onSignIn} />
    </View>
  );
}

function JoinForm(props: {
  readonly invitation: CabriCodeInvitationPreview;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const failureMessage = useFailureMessage();
  const { invitation } = props;
  const { pending, problem, run } = useRequest();
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const passwordInput = useRef<TextInputInstance>(null);
  const [challenge, setChallenge] = useState<string | null>(null);
  const ready = name.trim() !== "" && password !== "";
  const join = async () => {
    // Signing in closes this form, so a failure from here on needs a dialog of its own.
    try {
      await changeOrganization(() => acceptInvitation(invitation));
    } catch (error) {
      Dialog.alert(gt`Could not join the organization`, failureMessage(error));
    }
  };
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      const wanted = await authenticateInvitee({ invitation, name: name.trim(), password });
      if (wanted === null) await join();
      else setChallenge(wanted);
    });
  };

  if (challenge !== null) {
    return <MfaForm challenge={challenge} onVerified={join} onBack={() => setChallenge(null)} />;
  }

  return (
    <View className="gap-3">
      <Text accessibilityRole="header" className="text-lg font-t3-bold">
        {gt`Join ${{ organization: invitation.organizationName }}`}
      </Text>
      <Text className="text-sm text-foreground-muted">
        {gt`You are invited as ${{ email: invitation.email }}. If you already have an account, enter its password.`}
      </Text>
      <FormField
        label={gt`Name`}
        accessibilityLabel={gt`Name`}
        placeholder={gt`Name`}
        value={name}
        onChangeText={setName}
        editable={!pending}
        autoComplete="name"
        textContentType="name"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => passwordInput.current?.focus()}
      />
      <FormField
        ref={passwordInput}
        label={gt`Password`}
        accessibilityLabel={gt`Password`}
        placeholder={gt`Password`}
        value={password}
        onChangeText={setPassword}
        editable={!pending}
        secureTextEntry
        autoCapitalize="none"
        autoComplete="password"
        autoCorrect={false}
        textContentType="password"
        returnKeyType="go"
        onSubmitEditing={submit}
      />
      {problem ? <ErrorBanner message={problem} /> : null}
      <Button
        label={gt`Join`}
        tone="primary"
        fullWidth
        disabled={!ready}
        loading={pending}
        onPress={submit}
      />
      <Button label={gt`Back`} tone="text" fullWidth disabled={pending} onPress={props.onBack} />
    </View>
  );
}
