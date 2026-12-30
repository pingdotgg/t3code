import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { parseInvitationId } from "@t3tools/client-runtime/relay";
import type { CabriCodeInvitationPreview } from "@t3tools/contracts/cabricodeCloud";
import type { SecureTextFieldView } from "app-t3uikit";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { isWrongMfaCode } from "../../cloud/cabricodeAuth.ts";
import { useMessages } from "../../i18n/messages.ts";
import {
  cabricodeAccount,
  completeConnectMfa,
  joinConnectOrganization,
  previewInvitation,
  signInToConnect,
  startProviderSignIn,
} from "../../state/cloud.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SecureTextField } from "../../ui/SecureTextField.tsx";
import { useTheme } from "../../ui/theme.ts";

/** Runs one request at a time and keeps what went wrong for the form to show. */
function useRequest() {
  const m = useMessages();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (request: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setProblem(null);
    try {
      await request();
    } catch (error) {
      setProblem(errorDisplayMessage(error, m) ?? m(msg("Something went wrong. Try again.")));
    } finally {
      setPending(false);
    }
  };
  return { pending, problem, run };
}

function FormPage(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <ScrollPage
      gap={20}
      paddingTop={16}
      paddingBottom={24}
      paddingHorizontal={20}
      background={theme.sheet}
    >
      {props.children}
    </ScrollPage>
  );
}

/** A right password for an account that also wants a code. */
interface Challenge {
  readonly challengeToken: string;
  readonly invitation?: CabriCodeInvitationPreview;
}

/** Email and password, or an invitation. `onSignedIn` runs once the account is active here. */
export function AccountSignInForm(props: { readonly onSignedIn: () => void }) {
  const [page, setPage] = useState<"sign-in" | "invitation" | CabriCodeInvitationPreview>(
    "sign-in",
  );
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  if (challenge !== null) {
    return (
      <MfaPage
        challenge={challenge}
        onSignedIn={props.onSignedIn}
        onBack={() => setChallenge(null)}
      />
    );
  }
  if (page === "sign-in") {
    return (
      <SignInPage
        onSignedIn={props.onSignedIn}
        onChallenge={setChallenge}
        onInvitation={() => setPage("invitation")}
      />
    );
  }
  return page === "invitation" ? (
    <InvitationLinkPage onFound={setPage} onBack={() => setPage("sign-in")} />
  ) : (
    <JoinPage
      invitation={page}
      onSignedIn={props.onSignedIn}
      onChallenge={setChallenge}
      onBack={() => setPage("invitation")}
    />
  );
}

function MfaPage(props: {
  readonly challenge: Challenge;
  readonly onSignedIn: () => void;
  readonly onBack: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  const [code, setCode] = useState("");
  const [ended, setEnded] = useState(false);
  const ready = code.trim().length >= 6 && !pending && !ended;

  return (
    <FormPage>
      <View key="about" layout={{ gap: 6 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {m(msg("Two-factor verification"))}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(msg("Enter the code from your authenticator app, or one of your backup codes."))}
        </Text>
      </View>
      <GroupedSection key="fields" {...(problem === null ? {} : { problem })}>
        <View key="code" layout={{ paddingHorizontal: 12 }}>
          <TextInput
            layout={{ height: 44 }}
            verbatim
            placeholder={m(msg("Authentication code"))}
            onTextChanged={({ text }) => setCode(text)}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={pending ? m(msg("Verifying…")) : m(msg("Verify"))}
        tone="primary"
        fullWidth
        disabled={!ready}
        onPress={() => {
          if (!ready) return;
          void run(async () => {
            try {
              await completeConnectMfa({ ...props.challenge, code });
            } catch (error) {
              setEnded(!isWrongMfaCode(error));
              throw error;
            }
            props.onSignedIn();
          });
        }}
      />
      <Button
        key="back"
        label={m(msg("Back"))}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onBack}
      />
    </FormPage>
  );
}

function SignInPage(props: {
  readonly onSignedIn: () => void;
  readonly onChallenge: (challenge: Challenge) => void;
  readonly onInvitation: () => void;
}) {
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  // The password stays in the native field and this ref, never in rendered state.
  const password = useRef("");
  const passwordField = useRef<SecureTextFieldView | null>(null);
  const [email, setEmail] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const ready = email !== "" && hasPassword && !pending;
  // The password still works when this read fails, so there is nothing to report.
  const providers = AsyncResult.getOrElse(
    useAtomValue(cabricodeAccount.ssoProvidersAtom),
    () => [],
  );

  const submit = async () => {
    if (!ready) return;
    await run(async () => {
      const challengeToken = await signInToConnect({ email, password: password.current });
      password.current = "";
      passwordField.current?.clear();
      if (challengeToken === null) props.onSignedIn();
      else props.onChallenge({ challengeToken });
    });
  };

  return (
    <FormPage>
      <GroupedSection key="fields" separated {...(problem === null ? {} : { problem })}>
        <View key="email" layout={{ paddingHorizontal: 12 }}>
          <SecureTextField
            credential="username"
            placeholder={m(msg("Email"))}
            editable={!pending}
            onChangeText={(text) => setEmail(text.trim())}
            onSubmit={() => passwordField.current?.focusField()}
          />
        </View>
        <View key="password" layout={{ paddingHorizontal: 12 }}>
          <SecureTextField
            credential="password"
            placeholder={m(msg("Password"))}
            editable={!pending}
            onChangeText={(text) => {
              password.current = text;
              setHasPassword(text !== "");
            }}
            onSubmit={() => void submit()}
            onMount={(view) => {
              passwordField.current = view;
            }}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={pending ? m(msg("Signing in…")) : m(msg("Sign in"))}
        tone="primary"
        fullWidth
        disabled={!ready}
        onPress={() => void submit()}
      />
      {providers.map(({ providerId, displayName }) => (
        <Button
          key={`provider:${providerId}`}
          label={m(msg`Continue with ${{ provider: displayName }}`)}
          fullWidth
          disabled={pending}
          onPress={() => startProviderSignIn(providerId)}
        />
      ))}
      <Button
        key="invitation"
        label={m(msg("I have an invitation"))}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onInvitation}
      />
    </FormPage>
  );
}

function InvitationLinkPage(props: {
  readonly onFound: (invitation: CabriCodeInvitationPreview) => void;
  readonly onBack: () => void;
}) {
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  const [link, setLink] = useState("");
  const id = parseInvitationId(link);

  return (
    <FormPage>
      <GroupedSection key="fields" {...(problem === null ? {} : { problem })}>
        <View key="link" layout={{ paddingHorizontal: 12 }}>
          <TextInput
            layout={{ height: 44 }}
            verbatim
            placeholder={m(msg("Invitation link"))}
            onTextChanged={({ text }) => setLink(text)}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={m(msg("Continue"))}
        tone="primary"
        fullWidth
        disabled={id === null || pending}
        onPress={() => {
          if (id !== null) void run(async () => props.onFound(await previewInvitation(id)));
        }}
      />
      <Button
        key="back"
        label={m(msg("Back"))}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onBack}
      />
    </FormPage>
  );
}

function JoinPage(props: {
  readonly invitation: CabriCodeInvitationPreview;
  readonly onSignedIn: () => void;
  readonly onChallenge: (challenge: Challenge) => void;
  readonly onBack: () => void;
}) {
  const { invitation } = props;
  const theme = useTheme();
  const m = useMessages();
  const { pending, problem, run } = useRequest();
  // Kept out of rendered state, like the sign-in password.
  const password = useRef("");
  const passwordField = useRef<SecureTextFieldView | null>(null);
  const [name, setName] = useState("");
  const [hasPassword, setHasPassword] = useState(false);
  const ready = name.trim() !== "" && hasPassword && !pending;

  const submit = async () => {
    if (!ready) return;
    await run(async () => {
      const challengeToken = await joinConnectOrganization({
        invitation,
        name: name.trim(),
        password: password.current,
      });
      password.current = "";
      passwordField.current?.clear();
      if (challengeToken === null) props.onSignedIn();
      else props.onChallenge({ challengeToken, invitation });
    });
  };

  return (
    <FormPage>
      <View key="about" layout={{ gap: 6 }}>
        <Text fontSize={20} fontWeight="bold" color={theme.foreground} numberOfLines={0}>
          {m(msg`Join ${{ organization: invitation.organizationName }}`)}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {m(
            msg`You are invited as ${{ email: invitation.email }}. If you already have an account, enter its password.`,
          )}
        </Text>
      </View>
      <GroupedSection key="fields" separated {...(problem === null ? {} : { problem })}>
        <View key="name" layout={{ paddingHorizontal: 12 }}>
          <TextInput
            layout={{ height: 44 }}
            placeholder={m(msg("Name"))}
            onTextChanged={({ text }) => setName(text)}
          />
        </View>
        <View key="password" layout={{ paddingHorizontal: 12 }}>
          <SecureTextField
            credential="password"
            placeholder={m(msg("Password"))}
            editable={!pending}
            onChangeText={(text) => {
              password.current = text;
              setHasPassword(text !== "");
            }}
            onSubmit={() => void submit()}
            onMount={(view) => {
              passwordField.current = view;
            }}
          />
        </View>
      </GroupedSection>
      <Button
        key="submit"
        label={m(msg("Join"))}
        tone="primary"
        fullWidth
        disabled={!ready}
        onPress={() => void submit()}
      />
      <Button
        key="back"
        label={m(msg("Back"))}
        tone="text"
        fullWidth
        disabled={pending}
        onPress={props.onBack}
      />
    </FormPage>
  );
}
