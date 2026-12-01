import {
  ClerkProvider as UpstreamClerkProvider,
  UserButton as UpstreamUserButton,
  useAuth as upstreamUseAuth,
  useClerk as upstreamUseClerk,
  type ClerkProviderProps,
} from "@clerk/react-upstream";
import React, {
  Children,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

import { isRiparianOnPremMode, resolveRiparianConfig } from "./riparianConfig";

export * from "@clerk/react-upstream";

export const RIPARIAN_SESSION_STORAGE_KEY = "riparian:session_token";
const RELAY_TOKEN_EXPIRY_BUFFER_MS = 30_000;
const RELAY_TOKEN_DEFAULT_TTL_MS = 5 * 60_000;

export interface RiparianUser {
  readonly id: string;
  readonly email: string;
  readonly name?: string | null;
}

interface ClerkCompatUser {
  readonly id: string;
  readonly primaryEmailAddress: { readonly emailAddress: string };
  readonly fullName: string | null;
}

interface ClerkCompatResources {
  readonly client?: { readonly id?: string | null | undefined } | null | undefined;
  readonly user?: ClerkCompatUser | null | undefined;
}

type ClerkCompatListener = (resources: ClerkCompatResources) => void;

interface ImperativeCustomPage {
  readonly label: string;
  readonly url: string;
  readonly mount?: (element: HTMLDivElement) => void;
  readonly unmount?: () => void;
  readonly mountIcon?: (element: HTMLDivElement) => void;
  readonly unmountIcon?: () => void;
}

interface DeclarativeProfilePage {
  readonly label: string;
  readonly url: string;
  readonly labelIcon?: ReactNode;
  readonly children?: ReactNode;
}

interface OpenUserProfileOptions {
  readonly __experimental_startPath?: string;
  readonly customPages?: ReadonlyArray<ImperativeCustomPage>;
}

interface RiparianAuthContextValue {
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly userId: string | null | undefined;
  readonly user: RiparianUser | null;
  readonly initialized: boolean;
  readonly status: "loading" | "ready" | "error";
  readonly getToken: () => Promise<string | null>;
  readonly signOut: (options?: { readonly redirectUrl?: string }) => Promise<void>;
  readonly openSignIn: () => void;
  readonly openUserProfile: (options?: OpenUserProfileOptions) => void;
  readonly clerk: ReturnType<typeof upstreamUseClerk>;
}

const RiparianAuthContext = createContext<RiparianAuthContextValue | null>(null);

function readStoredSessionToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage?.getItem(RIPARIAN_SESSION_STORAGE_KEY)?.trim() || null;
  } catch {
    return null;
  }
}

function writeStoredSessionToken(token: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (token) {
      window.localStorage?.setItem(RIPARIAN_SESSION_STORAGE_KEY, token);
    } else {
      window.localStorage?.removeItem(RIPARIAN_SESSION_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors (e.g. private browsing quota).
  }
}

function buildAuthUrl(path: string): string {
  const { authBaseUrl } = resolveRiparianConfig();
  return `${authBaseUrl}${path}`;
}

function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = readStoredSessionToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function toClerkUser(user: RiparianUser): ClerkCompatUser {
  return {
    id: user.id,
    primaryEmailAddress: { emailAddress: user.email },
    fullName: user.name ?? null,
  };
}

function parseUserFromPayload(data: Record<string, unknown>): RiparianUser | null {
  const nested = data.user;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const record = nested as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    const email = typeof record.email === "string" ? record.email.trim() : "";
    if (id) {
      return {
        id,
        email,
        name: typeof record.name === "string" ? record.name : null,
      };
    }
  }
  if (data.authenticated === true && typeof data.user_id === "string" && data.user_id.trim()) {
    return {
      id: data.user_id.trim(),
      email: typeof data.email === "string" ? data.email.trim() : "",
      name: typeof data.name === "string" ? data.name : null,
    };
  }
  return null;
}

function parseSessionTokenFromPayload(data: Record<string, unknown>): string | null {
  for (const key of ["token", "session_token", "access_token"] as const) {
    const value = data[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function decodeJwtExpiryMs(jwt: string): number | null {
  const parts = jwt.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const base64 = parts[1].replace(/-/gu, "+").replace(/_/gu, "/");
    const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
    const payload = JSON.parse(atob(padded)) as { exp?: unknown };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

function parseExpiryMs(value: unknown, token: string): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return decodeJwtExpiryMs(token) ?? Date.now() + RELAY_TOKEN_DEFAULT_TTL_MS;
}

async function extractErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as Record<string, unknown>;
    if (typeof body.error === "string" && body.error.trim()) return body.error.trim();
    if (typeof body.message === "string" && body.message.trim()) return body.message.trim();
    if (typeof body.detail === "string" && body.detail.trim()) return body.detail.trim();
  } catch {
    // Ignore non-JSON error bodies.
  }
  return fallback;
}

export function RiparianAuthProvider({ children }: { readonly children: ReactNode }) {
  const [isLoaded, setIsLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [initialized, setInitialized] = useState(true);
  const [user, setUser] = useState<RiparianUser | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [profileModal, setProfileModal] = useState<{
    readonly open: boolean;
    readonly startPath?: string;
    readonly customPages?: ReadonlyArray<ImperativeCustomPage>;
  }>({ open: false });

  const listenersRef = useRef<Set<ClerkCompatListener>>(new Set());
  const stateRef = useRef<{
    isLoaded: boolean;
    loadFailed: boolean;
    user: RiparianUser | null;
  }>({ isLoaded: false, loadFailed: false, user: null });
  const relayTokenCacheRef = useRef<{ readonly token: string; readonly expiresAtMs: number } | null>(
    null,
  );
  const relayTokenInFlightRef = useRef<Promise<string | null> | null>(null);

  const emitResources = useCallback(
    (nextLoaded: boolean, nextLoadFailed: boolean, nextUser: RiparianUser | null) => {
      stateRef.current = { isLoaded: nextLoaded, loadFailed: nextLoadFailed, user: nextUser };
      const resources: ClerkCompatResources = nextLoaded
        ? {
            client: nextLoadFailed ? null : { id: "riparian-client" },
            user: nextUser ? toClerkUser(nextUser) : null,
          }
        : { client: undefined, user: undefined };
      for (const listener of listenersRef.current) {
        listener(resources);
      }
    },
    [],
  );

  const clearSessionState = useCallback(() => {
    writeStoredSessionToken(null);
    relayTokenCacheRef.current = null;
    relayTokenInFlightRef.current = null;
    setUser(null);
    emitResources(true, false, null);
  }, [emitResources]);

  const refreshStatus = useCallback(async () => {
    try {
      const response = await fetch(buildAuthUrl("/api/v1/auth/status"), {
        method: "GET",
        credentials: "include",
        headers: buildAuthHeaders(),
      });
      if (!response.ok) {
        if (response.status === 401) {
          writeStoredSessionToken(null);
          setInitialized(true);
          setUser(null);
          setLoadFailed(false);
          setIsLoaded(true);
          emitResources(true, false, null);
          return;
        }
        throw new Error(`Auth status returned HTTP ${response.status}`);
      }
      const data = (await response.json()) as Record<string, unknown>;
      const nextInitialized =
        typeof data.initialized === "boolean"
          ? data.initialized
          : typeof data.setup_required === "boolean"
            ? !data.setup_required
            : true;
      const nextUser = data.authenticated === false ? null : parseUserFromPayload(data);
      if (!nextUser) {
        relayTokenCacheRef.current = null;
      }
      setInitialized(nextInitialized);
      setUser(nextUser);
      setLoadFailed(false);
      setIsLoaded(true);
      emitResources(true, false, nextUser);
    } catch {
      setLoadFailed(true);
      setIsLoaded(true);
      emitResources(true, true, null);
    }
  }, [emitResources]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial Riparian auth status on provider mount
  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const getToken = useCallback(async (): Promise<string | null> => {
    if (!stateRef.current.user) return null;
    const cached = relayTokenCacheRef.current;
    if (cached && cached.expiresAtMs - Date.now() > RELAY_TOKEN_EXPIRY_BUFFER_MS) {
      return cached.token;
    }
    if (relayTokenInFlightRef.current) {
      return relayTokenInFlightRef.current;
    }
    const request = (async () => {
      try {
        const response = await fetch(buildAuthUrl("/api/v1/auth/relay-token"), {
          method: "GET",
          credentials: "include",
          headers: buildAuthHeaders(),
        });
        if (response.status === 401) {
          clearSessionState();
          return null;
        }
        if (!response.ok) {
          return null;
        }
        const data = (await response.json()) as Record<string, unknown>;
        const token = typeof data.token === "string" && data.token.trim() ? data.token.trim() : null;
        if (!token) return null;
        const expiresAtMs = parseExpiryMs(data.expires_at ?? data.expiresAt, token);
        relayTokenCacheRef.current = { token, expiresAtMs };
        return token;
      } catch {
        return null;
      } finally {
        relayTokenInFlightRef.current = null;
      }
    })();
    relayTokenInFlightRef.current = request;
    return request;
  }, [clearSessionState]);

  const signOut = useCallback(
    async (options?: { readonly redirectUrl?: string }): Promise<void> => {
      try {
        await fetch(buildAuthUrl("/api/v1/auth/logout"), {
          method: "POST",
          credentials: "include",
          headers: buildAuthHeaders(),
        });
      } catch {
        // Proceed with local sign-out even if server logout fails.
      }
      clearSessionState();
      if (options?.redirectUrl && typeof window !== "undefined") {
        window.location.assign(options.redirectUrl);
      }
    },
    [clearSessionState],
  );

  const openSignIn = useCallback(() => {
    setSignInOpen(true);
  }, []);

  const openUserProfile = useCallback((options?: OpenUserProfileOptions) => {
    setProfileModal({
      open: true,
      ...(options?.__experimental_startPath
        ? { startPath: options.__experimental_startPath }
        : {}),
      ...(options?.customPages ? { customPages: options.customPages } : {}),
    });
  }, []);

  const handleAuthenticated = useCallback(
    async (data: Record<string, unknown>) => {
      const sessionToken = parseSessionTokenFromPayload(data);
      if (sessionToken) {
        writeStoredSessionToken(sessionToken);
      }
      relayTokenCacheRef.current = null;
      relayTokenInFlightRef.current = null;
      const nextUser = parseUserFromPayload(data);
      if (nextUser) {
        setInitialized(true);
        setUser(nextUser);
        setLoadFailed(false);
        setIsLoaded(true);
        emitResources(true, false, nextUser);
        setSignInOpen(false);
        return;
      }
      await refreshStatus();
      setSignInOpen(false);
    },
    [emitResources, refreshStatus],
  );

  // Stable Clerk-compatible facade so ManagedRelayAuthProvider attaches once for provider lifetime.
  const clerk = useMemo(() => {
    const session = {
      getToken: async () => getToken(),
    };
    const instance = {
      get status() {
        if (!stateRef.current.isLoaded) return "loading";
        return stateRef.current.loadFailed ? "error" : "ready";
      },
      get session() {
        return stateRef.current.user ? session : null;
      },
      get user() {
        return stateRef.current.user ? toClerkUser(stateRef.current.user) : null;
      },
      addListener(listener: ClerkCompatListener) {
        listenersRef.current.add(listener);
        const current = stateRef.current;
        if (current.isLoaded) {
          listener({
            client: current.loadFailed ? null : { id: "riparian-client" },
            user: current.user ? toClerkUser(current.user) : null,
          });
        }
        return () => {
          listenersRef.current.delete(listener);
        };
      },
      openSignIn: () => openSignIn(),
      openUserProfile: (options?: OpenUserProfileOptions) => openUserProfile(options),
      signOut: (options?: { readonly redirectUrl?: string }) => signOut(options),
    };
    return instance as unknown as ReturnType<typeof upstreamUseClerk>;
  }, [getToken, openSignIn, openUserProfile, signOut]);

  const status: "loading" | "ready" | "error" = !isLoaded
    ? "loading"
    : loadFailed
      ? "error"
      : "ready";

  const contextValue = useMemo<RiparianAuthContextValue>(
    () => ({
      isLoaded,
      isSignedIn: isLoaded ? user !== null : undefined,
      userId: isLoaded ? (user?.id ?? null) : undefined,
      user,
      initialized,
      status,
      getToken,
      signOut,
      openSignIn,
      openUserProfile,
      clerk,
    }),
    [
      clerk,
      getToken,
      initialized,
      isLoaded,
      openSignIn,
      openUserProfile,
      signOut,
      status,
      user,
    ],
  );

  return (
    <RiparianAuthContext.Provider value={contextValue}>
      {children}
      {signInOpen ? (
        <RiparianSignInModal
          initialized={initialized}
          onClose={() => setSignInOpen(false)}
          onAuthenticated={handleAuthenticated}
        />
      ) : null}
      {profileModal.open && user ? (
        <RiparianProfileModal
          user={user}
          startPath={profileModal.startPath}
          imperativePages={profileModal.customPages}
          onClose={() => setProfileModal({ open: false })}
          onSignOut={() => {
            setProfileModal({ open: false });
            void signOut();
          }}
        />
      ) : null}
    </RiparianAuthContext.Provider>
  );
}

function RiparianSignInModal({
  initialized,
  onClose,
  onAuthenticated,
}: {
  readonly initialized: boolean;
  readonly onClose: () => void;
  readonly onAuthenticated: (data: Record<string, unknown>) => Promise<void>;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Escape key to dismiss modal
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, submitting]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError("Email and password are required.");
      return;
    }
    if (!initialized && password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setSubmitting(true);
    try {
      const endpoint = initialized ? "/api/v1/auth/login" : "/api/v1/auth/setup";
      const response = await fetch(buildAuthUrl(endpoint), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: trimmedEmail, password }),
      });
      if (!response.ok) {
        const message = await extractErrorMessage(
          response,
          initialized ? "Invalid email or password." : "Could not create admin account.",
        );
        setError(message);
        return;
      }
      const data = (await response.json()) as Record<string, unknown>;
      await onAuthenticated(data);
    } catch {
      setError("Could not reach the Riparian authentication server.");
    } finally {
      setSubmitting(false);
    }
  };

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="riparian-auth-dialog-title"
        className="w-full max-w-sm rounded-2xl border border-border bg-card p-6 text-foreground shadow-xl"
      >
        <div className="mb-4">
          <h2 id="riparian-auth-dialog-title" className="text-lg font-semibold">
            {initialized ? "Sign in" : "Create admin account"}
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {initialized
              ? "Sign in with your Riparian account to connect your environments."
              : "Set up the initial administrator account for this Riparian instance."}
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="riparian-auth-email" className="block text-xs font-medium">
              Email
            </label>
            <input
              id="riparian-auth-email"
              type="email"
              autoComplete="email"
              autoFocus
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              disabled={submitting}
              className="w-full rounded-lg border border-border bg-secondary px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
              placeholder="admin@company.local"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="riparian-auth-password" className="block text-xs font-medium">
              Password
            </label>
            <input
              id="riparian-auth-password"
              type="password"
              autoComplete={initialized ? "current-password" : "new-password"}
              required
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              disabled={submitting}
              className="w-full rounded-lg border border-border bg-secondary px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
            />
          </div>

          {!initialized ? (
            <div className="space-y-1">
              <label htmlFor="riparian-auth-confirm" className="block text-xs font-medium">
                Confirm password
              </label>
              <input
                id="riparian-auth-confirm"
                type="password"
                autoComplete="new-password"
                required
                value={confirmPassword}
                onChange={(event) => setConfirmPassword(event.target.value)}
                disabled={submitting}
                className="w-full rounded-lg border border-border bg-secondary px-3 py-2 text-sm text-foreground outline-none focus:ring-2 focus:ring-ring"
              />
            </div>
          ) : null}

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-accent disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-lg bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
            >
              {submitting
                ? initialized
                  ? "Signing in…"
                  : "Creating…"
                : initialized
                  ? "Sign in"
                  : "Create account"}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body,
  );
}

function ImperativeMountHost({
  mount,
  unmount,
}: {
  readonly mount?: ((element: HTMLDivElement) => void) | undefined;
  readonly unmount?: (() => void) | undefined;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts Clerk-style custom profile page portal target
  useEffect(() => {
    const element = ref.current;
    if (!element || !mount) return;
    mount(element);
    return () => {
      unmount?.();
    };
  }, [mount, unmount]);
  return <div ref={ref} />;
}

function RiparianProfileModal({
  user,
  startPath,
  declarativePages,
  imperativePages,
  onClose,
  onSignOut,
}: {
  readonly user: RiparianUser;
  readonly startPath?: string | undefined;
  readonly declarativePages?: ReadonlyArray<DeclarativeProfilePage> | undefined;
  readonly imperativePages?: ReadonlyArray<ImperativeCustomPage> | undefined;
  readonly onClose: () => void;
  readonly onSignOut: () => void;
}) {
  const normalizedStart = startPath?.replace(/^\/+/u, "") ?? "";
  const pages = useMemo(() => {
    const list: Array<{
      readonly url: string;
      readonly label: string;
      readonly icon?: ReactNode;
      readonly content?: ReactNode;
      readonly imperative?: ImperativeCustomPage;
    }> = [];
    for (const page of declarativePages ?? []) {
      list.push({
        url: page.url,
        label: page.label,
        icon: page.labelIcon,
        content: page.children,
      });
    }
    for (const page of imperativePages ?? []) {
      list.push({
        url: page.url,
        label: page.label,
        imperative: page,
      });
    }
    return list;
  }, [declarativePages, imperativePages]);

  const [activeTab, setActiveTab] = useState<string>(() => {
    if (normalizedStart && pages.some((page) => page.url === normalizedStart)) {
      return normalizedStart;
    }
    return pages[0]?.url ?? "__account__";
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles Escape key to dismiss modal
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  if (typeof document === "undefined") return null;

  const activePage = pages.find((page) => page.url === activeTab) ?? null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Account settings"
        className="flex max-h-[80vh] w-full max-w-2xl overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-xl"
      >
        <aside className="flex w-48 shrink-0 flex-col border-r border-border bg-secondary/40 p-3">
          <div className="mb-3 px-2">
            <p className="truncate text-xs font-medium">{user.name || user.email || user.id}</p>
            {user.email ? (
              <p className="truncate text-2xs text-muted-foreground">{user.email}</p>
            ) : null}
          </div>
          <nav className="flex flex-1 flex-col gap-1">
            <button
              type="button"
              onClick={() => setActiveTab("__account__")}
              className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium ${
                activeTab === "__account__"
                  ? "bg-accent text-foreground"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
              }`}
            >
              Account
            </button>
            {pages.map((page) => (
              <button
                key={page.url}
                type="button"
                onClick={() => setActiveTab(page.url)}
                className={`flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium ${
                  activeTab === page.url
                    ? "bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                }`}
              >
                {page.icon ??
                  (page.imperative?.mountIcon ? (
                    <ImperativeMountHost
                      mount={page.imperative.mountIcon}
                      unmount={page.imperative.unmountIcon}
                    />
                  ) : null)}
                <span className="truncate">{page.label}</span>
              </button>
            ))}
          </nav>
          <button
            type="button"
            onClick={onSignOut}
            className="mt-3 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            Sign out
          </button>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between border-b border-border px-5 py-3">
            <h2 className="text-sm font-semibold">{activePage?.label ?? "Account"}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              Close
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-5">
            {activePage ? (
              activePage.imperative ? (
                <ImperativeMountHost
                  key={activePage.url}
                  mount={activePage.imperative.mount}
                  unmount={activePage.imperative.unmount}
                />
              ) : (
                activePage.content
              )
            ) : (
              <div className="space-y-3 text-sm">
                <div>
                  <p className="text-xs text-muted-foreground">Email</p>
                  <p className="font-medium">{user.email || "—"}</p>
                </div>
                <div>
                  <p className="text-xs text-muted-foreground">Account ID</p>
                  <p className="font-mono text-xs text-muted-foreground">{user.id}</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function extractDeclarativeProfilePages(children: ReactNode): ReadonlyArray<DeclarativeProfilePage> {
  const pages: DeclarativeProfilePage[] = [];
  Children.forEach(children, (child) => {
    if (!isValidElement(child)) return;
    const props = child.props as Partial<DeclarativeProfilePage> | null;
    if (props && typeof props.label === "string" && typeof props.url === "string") {
      pages.push({
        label: props.label,
        url: props.url,
        labelIcon: props.labelIcon,
        children: props.children,
      });
    }
  });
  return pages;
}

function RiparianUserButton({ children }: { readonly children?: ReactNode }) {
  const ctx = useContext(RiparianAuthContext);
  const [menuOpen, setMenuOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses popover on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  if (!ctx || !ctx.user) return null;

  const user = ctx.user;
  const initial = (user.name || user.email || user.id).slice(0, 1).toUpperCase();
  const declarativePages = extractDeclarativeProfilePages(children);

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        aria-label={user.email || "Account menu"}
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((open) => !open)}
        className="mb-1 flex size-7 items-center justify-center rounded-lg bg-primary text-xs font-semibold text-primary-foreground hover:opacity-90"
      >
        {initial}
      </button>

      {menuOpen ? (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-50 mb-2 w-56 rounded-xl border border-border bg-card p-1.5 text-foreground shadow-lg"
        >
          <div className="border-b border-border px-2.5 py-2">
            <p className="truncate text-xs font-medium">{user.name || user.email || user.id}</p>
            {user.email ? (
              <p className="truncate text-2xs text-muted-foreground">{user.email}</p>
            ) : null}
          </div>
          <div className="mt-1 space-y-0.5">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                setProfileOpen(true);
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-accent"
            >
              Manage account
            </button>
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setMenuOpen(false);
                void ctx.signOut();
              }}
              className="flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-accent"
            >
              Sign out
            </button>
          </div>
        </div>
      ) : null}

      {profileOpen ? (
        <RiparianProfileModal
          user={user}
          declarativePages={declarativePages}
          onClose={() => setProfileOpen(false)}
          onSignOut={() => {
            setProfileOpen(false);
            void ctx.signOut();
          }}
        />
      ) : null}
    </div>
  );
}

export function ClerkProvider(props: ClerkProviderProps) {
  if (isRiparianOnPremMode()) {
    return <RiparianAuthProvider>{props.children}</RiparianAuthProvider>;
  }
  return <UpstreamClerkProvider {...props} />;
}

export function useAuth(
  params?: Parameters<typeof upstreamUseAuth>[0],
): ReturnType<typeof upstreamUseAuth> {
  const ctx = useContext(RiparianAuthContext);
  if (ctx !== null) {
    return {
      isLoaded: ctx.isLoaded,
      isSignedIn: ctx.isSignedIn,
      userId: ctx.userId,
      sessionId: ctx.isLoaded ? (ctx.user ? "riparian-session" : null) : undefined,
      getToken: ctx.getToken,
      signOut: ctx.signOut,
    } as unknown as ReturnType<typeof upstreamUseAuth>;
  }
  // oxlint-disable-next-line react-hooks/rules-of-hooks -- mode is fixed per root provider mount
  return upstreamUseAuth(params);
}

export function useClerk(): ReturnType<typeof upstreamUseClerk> {
  const ctx = useContext(RiparianAuthContext);
  if (ctx !== null) {
    return ctx.clerk;
  }
  // oxlint-disable-next-line react-hooks/rules-of-hooks -- mode is fixed per root provider mount
  return upstreamUseClerk();
}

type UpstreamUserButtonType = typeof UpstreamUserButton;

function UserButtonComponent(props: React.ComponentProps<UpstreamUserButtonType>) {
  const ctx = useContext(RiparianAuthContext);
  if (ctx !== null || isRiparianOnPremMode()) {
    return <RiparianUserButton>{props.children}</RiparianUserButton>;
  }
  return <UpstreamUserButton {...props} />;
}

export const UserButton: UpstreamUserButtonType = Object.assign(
  UserButtonComponent,
  UpstreamUserButton,
) as UpstreamUserButtonType;
