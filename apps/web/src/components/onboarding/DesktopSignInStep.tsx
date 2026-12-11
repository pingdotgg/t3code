import type { Clerk } from "@clerk/clerk-js";
import { passkeys } from "@clerk/electron/passkeys";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import * as Schema from "effect/Schema";
import { T, useGT } from "gt-react";
import { FingerprintPatternIcon, MailIcon } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { isElectron } from "../../env";
import { useLocalStorage } from "../../hooks/useLocalStorage";
import { useClientSettings, useClientSettingsHydrationStatus } from "../../hooks/useSettings";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { resolveClerkSignInProps } from "../clerk/authRedirect";
import { useClerkAuth, useClerkInstance } from "../clerk/clerkBridge";
import {
  ElectronClerkBoundary,
  type ManagedClerkInstance,
  useElectronClerkShellFailed,
} from "../clerk/DeferredElectronAuth";
import { GitHubIcon, GoogleIcon } from "../Icons";
import { Button, InlineButton } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

type SignInMethod = "github" | "google" | "email" | "passkey";

const SKIPPED_STORAGE_KEY = "t3code:desktop-welcome-sign-in-skipped:v1";

// A person who backs out is not shown an error.
const CANCELLED_CODES = new Set([
  "oauth_access_denied",
  "passkey_operation_aborted",
  "passkey_retrieval_cancelled",
]);

// IsomorphicClerk forwards clerk-js's environment getter, but @clerk/react leaves it untyped.
function hasEnvironment(clerk: object): clerk is Pick<Clerk, "__internal_environment"> {
  return "__internal_environment" in clerk;
}

/** The methods this Clerk instance turns on and this window can finish, in display order. */
function availableMethods(clerk: object): SignInMethod[] {
  const settings = hasEnvironment(clerk) ? clerk.__internal_environment?.userSettings : undefined;
  if (!settings) return [];
  const social = settings.authenticatableSocialStrategies;
  const firstFactor = (attribute: "email_address" | "passkey") =>
    settings.attributes[attribute]?.enabled === true &&
    settings.attributes[attribute].used_for_first_factor;
  const methods: SignInMethod[] = [];
  if (social.includes("oauth_github")) methods.push("github");
  if (social.includes("oauth_google")) methods.push("google");
  if (firstFactor("email_address")) methods.push("email");
  // Linux Electron on the app's own scheme has neither renderer WebAuthn nor the native bridge.
  if (firstFactor("passkey") && passkeys.isSupported()) methods.push("passkey");
  return methods;
}

/**
 * What a loading page shows as disabled rows. Every available method is in this list, so rows
 * can only go away when Clerk loads and Skip never moves down onto a sign-in row.
 */
function likelyMethods(): SignInMethod[] {
  return passkeys.isSupported()
    ? ["github", "google", "email", "passkey"]
    : ["github", "google", "email"];
}

function isCancelled(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    CANCELLED_CODES.has(String(error.code))
  );
}

/**
 * The first step of desktop setup: an optional T3 Connect sign-in before agent setup. It shows
 * only while a fresh desktop install is signed out of a configured, allowed Connect. In every
 * other case, and after Skip or a sign-in, it renders `children` (agent setup).
 */
export function DesktopSignInStep({
  enabled,
  children,
}: {
  // False for routes that ask for a specific part of setup, such as importing projects.
  readonly enabled: boolean;
  readonly children: ReactNode;
}) {
  const hydrated = useClientSettingsHydrationStatus() === "ready";
  const onboardingDone = useClientSettings((settings) => settings.onboardingCompletedAt) !== null;
  const connectDenied = managedCapabilityDenial(usePrimaryManagedPolicy(), "connect") !== undefined;
  const [skipped, setSkipped] = useLocalStorage(SKIPPED_STORAGE_KEY, false, Schema.Boolean);
  // Skip works even when storage refuses the write; storing it only spares the next launch.
  const [skippedNow, setSkippedNow] = useState(false);
  if (
    !enabled ||
    !isElectron ||
    !hasCloudPublicConfig() ||
    !hydrated ||
    onboardingDone ||
    connectDenied ||
    skipped ||
    skippedNow
  ) {
    return children;
  }
  return (
    <ElectronClerkBoundary>
      <SignedOutGate
        onSkip={() => {
          setSkippedNow(true);
          setSkipped(true);
        }}
      >
        {children}
      </SignedOutGate>
    </ElectronClerkBoundary>
  );
}

// Clerk hooks need the provider, which exists only when Connect is configured.
function SignedOutGate({
  onSkip,
  children,
}: {
  readonly onSkip: () => void;
  readonly children: ReactNode;
}) {
  const clerk = useClerkInstance();
  const shellFailed = useElectronClerkShellFailed();
  // Pending sessions count as signed in, as in Connect setup, so they never see this again.
  const { isLoaded, isSignedIn } = useClerkAuth({ treatPendingAsSignedOut: false });
  // A failed Clerk load leaves nothing to sign in with; local setup goes on.
  if (shellFailed || clerk?.status === "error" || (isLoaded && isSignedIn)) return children;
  // Undefined while Clerk loads, so no method is clickable before it is known to work.
  const methods = isLoaded && clerk !== null ? availableMethods(clerk) : undefined;
  if (methods?.length === 0) return children;
  return <SignInPage clerk={clerk} methods={methods} onSkip={onSkip} />;
}

function SignInPage({
  clerk,
  methods,
  onSkip,
}: {
  readonly clerk: ManagedClerkInstance | null;
  readonly methods: readonly SignInMethod[] | undefined;
  readonly onSkip: () => void;
}) {
  const gt = useGT();
  // Skip and each new attempt retire older attempts, so those show no error or fallback modal.
  // This cannot cancel an OAuth grant that the browser already finished.
  const attemptRef = useRef(0);
  // One sign-in at a time: the desktop OAuth transport keeps one attempt id per window, so a
  // second method started before the first opens its browser makes both callbacks fail.
  const [busy, setBusy] = useState(false);

  // Electron routes through the hash, so this keeps the Welcome page.
  const signInModalProps = () => resolveClerkSignInProps(window.location.href, true);

  const attempt = async (signIn: (isCurrent: () => boolean) => Promise<unknown>) => {
    const current = ++attemptRef.current;
    const isCurrent = () => current === attemptRef.current;
    setBusy(true);
    try {
      await signIn(isCurrent);
    } catch (error) {
      if (isCurrent() && !isCancelled(error)) {
        toastManager.add({
          type: "error",
          title: gt`Could not sign in`,
          description: gt`Try again, or skip for now.`,
        });
      }
    }
    if (isCurrent()) setBusy(false);
  };

  const signInWithProvider = async (
    loaded: ManagedClerkInstance,
    strategy: "oauth_github" | "oauth_google",
    isCurrent: () => boolean,
  ) => {
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
    const signIn = loaded.client?.signIn;
    // Without the desktop transport Clerk would send this window away; its modal handles that.
    if (!signIn || loaded.__internal_oauthTransport === null) {
      loaded.openSignIn(signInModalProps());
      return;
    }
    // Backing out of the browser sends no callback, and the SDK waits minutes for one, so focus
    // frees the buttons once the browser has opened. The transport opens it in the same task
    // that this attempt's new sign-in gets its redirect URL, so a fresh id with a URL means the
    // browser is open. Before then the buttons stay disabled, whatever focus does.
    const previousId = signIn.id;
    const listener = new AbortController();
    window.addEventListener(
      "focus",
      () => {
        if (!isCurrent()) listener.abort();
        else if (
          signIn.id !== previousId &&
          signIn.firstFactorVerification.externalVerificationRedirectURL
        ) {
          setBusy(false);
        }
      },
      { signal: listener.signal },
    );
    // The transport opens the system browser and replaces both URLs with its own callback.
    await signIn
      .authenticateWithRedirect({
        strategy,
        redirectUrl: window.location.href,
        redirectUrlComplete: window.location.href,
        __internal_callbackParams: {
          // Stay here once signed in: Connect setup opens over agent setup.
          __internal_navigateOnSetActive: async () => {},
          // A second factor or missing sign-up fields need Clerk's own screens, unless the
          // person has since skipped or started another method.
          __internal_navigate: async () => {
            if (isCurrent()) loaded.openSignIn(signInModalProps());
          },
        },
      })
      .finally(() => listener.abort());
  };

  const signInWithPasskey = async (loaded: ManagedClerkInstance, isCurrent: () => boolean) => {
    // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
    const signIn = loaded.client?.signIn;
    if (!signIn) return;
    const result = await signIn.authenticateWithPasskey({ flow: "discoverable" });
    if (result.status === "complete") {
      await loaded.setActive({ session: result.createdSessionId });
    } else if (isCurrent()) {
      loaded.openSignIn(signInModalProps());
    }
  };

  const signInWith = (method: SignInMethod) => {
    if (clerk === null) return;
    if (method === "email") {
      attemptRef.current += 1;
      // Clerk's own email flow covers codes, passwords and new accounts; hide the providers.
      clerk.openSignIn({
        ...signInModalProps(),
        appearance: { elements: { socialButtonsRoot: "hidden", dividerRow: "hidden" } },
      });
      return;
    }
    void attempt((isCurrent) =>
      method === "passkey"
        ? signInWithPasskey(clerk, isCurrent)
        : signInWithProvider(
            clerk,
            method === "github" ? "oauth_github" : "oauth_google",
            isCurrent,
          ),
    );
  };

  const buttons = {
    github: { label: gt`Sign in with GitHub`, icon: GitHubIcon },
    google: { label: gt`Sign in with Google`, icon: GoogleIcon },
    email: { label: gt`Sign in with email`, icon: MailIcon },
    passkey: { label: gt`Sign in with a passkey`, icon: FingerprintPatternIcon },
  } satisfies Record<SignInMethod, unknown>;

  return (
    <SidebarInset
      {...workspaceAreaProps("home", 1, gt`Welcome`)}
      role="main"
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {/* The desktop window only moves where CSS opts in, so keep a titlebar strip. */}
        <WorkspacePageHeader electron />
        {/* Short windows tighten spacing so Skip stays in view at the minimum window size. */}
        <div className="flex min-h-0 flex-1 overflow-y-auto scrollbar-gutter-both px-5 pt-3 pb-10 [@media(max-height:30rem)]:pt-1 [@media(max-height:30rem)]:pb-3">
          <div className="m-auto w-full max-w-98">
            <h1 className="text-3xl font-semibold tracking-tight text-foreground">
              <T>Welcome to T3 Code</T>
            </h1>
            <p className="mt-2.5 text-sm text-muted-foreground [@media(max-height:30rem)]:mt-1.5">
              <T>Sign in below for the best experience</T>
            </p>
            <div
              className="mt-6 grid gap-2 [@media(max-height:30rem)]:mt-3 [@media(max-height:30rem)]:gap-1.5"
              aria-busy={methods === undefined || busy}
            >
              {(methods ?? likelyMethods()).map((method) => {
                const { label, icon: Icon } = buttons[method];
                return (
                  <Button
                    key={method}
                    variant="outline"
                    size="lg"
                    disabled={methods === undefined || busy}
                    onClick={() => signInWith(method)}
                  >
                    <Icon aria-hidden className="mr-1" />
                    <span className="flex-1 text-start">{label}</span>
                  </Button>
                );
              })}
            </div>
            <div className="mt-2 flex justify-center text-sm [@media(max-height:30rem)]:mt-0.5">
              <InlineButton
                tone="muted"
                onClick={() => {
                  attemptRef.current += 1;
                  onSkip();
                }}
              >
                {/* Always underlined; the span also gives Skip its 44px target. */}
                <span className="flex min-h-11 items-center px-3 underline decoration-current/50 underline-offset-2 [@media(max-height:30rem)]:min-h-9">
                  {gt`Skip for now`}
                </span>
              </InlineButton>
            </div>
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}
