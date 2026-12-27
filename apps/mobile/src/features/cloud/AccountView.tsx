import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
} from "@t3tools/client-runtime/state/runtime";
import type { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import * as Effect from "effect/Effect";
import { useGT, useMessages } from "gt-react-native";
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
import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import {
  acceptInvitation,
  authenticateInvitee,
  previewInvitation,
  setActiveOrganization,
  signIn,
  useAuth,
  useOrganizations,
  useUser,
} from "./cabricodeAuth";
import { parseInvitationId } from "./cabricodeSession";
import { signOutOfCloud } from "./cloudAccountService";
import { refreshManagedRelayEnvironments } from "./managedRelayState";
import { ProfileButtonRow, ProfileRow, ProfileSectionHeader } from "./ProfileRows";
import { T3ConnectProfilePage } from "./T3ConnectProfilePage";

/** Relay tokens and the server list belong to the organization they were read for. */
async function reloadForOrganization() {
  const reset = await settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
  reportAtomCommandResult(reset, { label: "cloud organization change" });
  refreshManagedRelayEnvironments();
  await runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refreshAfterMutation, undefined);
}

function useFailureMessage() {
  const gt = useGT();
  const m = useMessages();
  return (error: unknown) => errorDisplayMessage(error, m) ?? gt`Something went wrong. Try again.`;
}

/** Runs one request at a time and keeps what went wrong for the form to show. */
function useRequest() {
  const failureMessage = useFailureMessage();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const running = useRef(false);
  const run = async (request: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setProblem(null);
    try {
      await request();
    } catch (error) {
      setProblem(failureMessage(error));
    }
    // Not in a finally clause: React Compiler skips a hook that has one.
    running.current = false;
    setPending(false);
  };
  return { pending, problem, run };
}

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
  return shownSignedIn ? <T3ConnectProfilePage header={<ProfileHeader />} /> : <SignedOutView />;
}

function ProfileHeader() {
  const gt = useGT();
  const failureMessage = useFailureMessage();
  const { user } = useUser();
  const { organizations, activeOrganizationId } = useOrganizations();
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
      {organizations?.length ? (
        <>
          <ProfileSectionHeader>{gt`Organizations`}</ProfileSectionHeader>
          <View className="px-2 pt-2">
            <ListSection separated>
              {organizations.map(({ id, name }) => (
                <ListChoiceRow
                  key={id}
                  label={name}
                  selected={id === activeOrganizationId}
                  disabled={pending}
                  onPress={() => {
                    if (id === activeOrganizationId) return;
                    run(gt`Could not switch organization`, async () => {
                      await setActiveOrganization(id);
                      await reloadForOrganization();
                    });
                  }}
                />
              ))}
            </ListSection>
          </View>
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
  const passwordInput = useRef<TextInputInstance>(null);
  const ready = email.trim() !== "" && password !== "";
  const submit = () => {
    if (ready) void run(() => signIn.email({ email: email.trim(), password }));
  };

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
  const ready = name.trim() !== "" && password !== "";
  const submit = () => {
    if (!ready) return;
    void run(async () => {
      await authenticateInvitee({ invitation, name: name.trim(), password });
      // Signing in closes this form, so a failure from here on needs a dialog of its own.
      try {
        await acceptInvitation(invitation);
      } catch (error) {
        Dialog.alert(gt`Could not join the organization`, failureMessage(error));
        return;
      }
      await reloadForOrganization();
    });
  };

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
