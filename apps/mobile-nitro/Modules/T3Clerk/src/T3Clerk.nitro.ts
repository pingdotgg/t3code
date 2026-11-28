import { Android, iOS, type HybridObject } from "nitro-core";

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

  /** A session JWT from the `jwtTemplate` JWT template, or `undefined` when signed out. */
  getToken(jwtTemplate: string): Promise<string | undefined>;

  /** The signed-in user, or `undefined` when signed out. */
  getUser(): ClerkUser | undefined;

  signOut(): Promise<void>;
}
