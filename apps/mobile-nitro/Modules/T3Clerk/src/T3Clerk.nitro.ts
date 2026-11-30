import { Android, iOS, type HybridObject } from "nitro-core";
import type { ViewController } from "react-nitro-renderer/hybrids";

export * from "#nitro/T3Clerk";

export interface ClerkUser {
  id: string;
  primaryEmail?: string;
}

/** Clerk sign-in through clerk-ios. Every method except `configure` needs `configure` first. */
@iOS({ language: "swift", implementation: { className: "HybridT3Clerk" } })
@Android({ language: "kotlin", implementation: { className: "HybridT3Clerk" } })
export declare class T3Clerk extends HybridObject {
  public constructor();

  /** Configures Clerk once and loads the stored client, so an existing session is restored. */
  configure(publishableKey: string): Promise<void>;

  /** Presents Clerk's sign-in sheet. Resolves after it closes, `true` when a session exists. */
  presentSignIn(): Promise<boolean>;

  /**
   * Presents apps/mobile's T3 Account sheet: Clerk's sign-in while signed out, then Clerk's
   * UserProfileView with a "T3 Connect" row that pushes `connectPage` (a React root already
   * rendered into it). `onSignedIn` runs when sign-in completes; `onSignedOut` when the profile
   * signs out, after which the sheet closes. `onDismiss` runs however the sheet closes.
   */
  presentAccount(
    connectPage: ViewController,
    onSignedIn: () => void,
    onSignedOut: () => void,
    onDismiss: () => void,
  ): void;

  /** A session JWT from the `jwtTemplate` JWT template, or `undefined` when signed out. */
  getToken(jwtTemplate: string): Promise<string | undefined>;

  /** The signed-in user, or `undefined` when signed out. */
  getUser(): ClerkUser | undefined;

  signOut(): Promise<void>;
}
