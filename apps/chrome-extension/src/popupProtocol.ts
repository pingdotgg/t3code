export type ConnectionState =
  | "connecting"
  | "connected"
  | "server_not_running"
  | "host_missing"
  | "rejected"
  | "unsupported"
  | "paused"
  | "disconnected";

export interface PopupProfile {
  /** What the user named this profile; empty until they do. */
  readonly label: string;
  readonly email: string | undefined;
  readonly browser: string;
}

export interface PopupChat {
  /** A chat's id, or "*" for every chat. */
  readonly id: string;
  readonly title: string;
}

export interface PopupView {
  readonly connection: ConnectionState;
  readonly profile: PopupProfile;
  readonly agentTabCount: number;
  /** Chats a tab can be shared with, the most recently active first, then every chat. */
  readonly chats: ReadonlyArray<PopupChat>;
  readonly tab:
    | {
        readonly id: number;
        /** The chat it is shared with, when it is. */
        readonly sharedWith: PopupChat | undefined;
        readonly shareable: boolean;
      }
    | undefined;
}

export type PopupRequest =
  | { readonly type: "view" }
  | { readonly type: "share"; readonly tabId: number; readonly chat: string }
  | { readonly type: "unshare"; readonly tabId: number }
  | { readonly type: "pause" }
  | { readonly type: "resume" }
  | { readonly type: "label"; readonly label: string };

export type PopupResponse =
  | { readonly ok: true; readonly view: PopupView }
  | { readonly ok: false; readonly message: string; readonly view: PopupView };
