/**
 * The extension is the last authority before a page is touched. It refuses privileged schemes,
 * the user's password managers, containers the user has not checked, and everything at once
 * while the kill switch is on.
 */

export const PROHIBITED_SCHEMES = [
  "about",
  "chrome",
  "file",
  "moz-extension",
  "view-source",
  "javascript",
  "data",
  "blob",
  "resource",
  "jar",
] as const;

export const BUILT_IN_DENYLIST = [
  "accounts.firefox.com",
  "sync.services.mozilla.com",
  "vault.bitwarden.com",
  "bitwarden.com",
  "my.1password.com",
  "1password.com",
  "start.1password.com",
  "lastpass.com",
  "dashlane.com",
  "keepersecurity.com",
  "keepersecurity.eu",
  "passwords.google.com",
] as const;

export interface PolicyState {
  readonly paused: boolean;
  readonly authorizedContainerIds: readonly string[];
  readonly denylist: readonly string[];
  readonly allowlist: readonly string[];
}

export class BridgeOperationError extends Error {
  readonly tag: string;
  readonly detail: unknown;

  constructor(tag: string, message: string, detail?: unknown) {
    super(message);
    this.name = "BridgeOperationError";
    this.tag = tag;
    this.detail = detail;
  }
}

export const executionError = (message: string, detail?: unknown) =>
  new BridgeOperationError("PreviewAutomationExecutionError", message, detail);

export const interruptedError = (message: string) =>
  new BridgeOperationError("PreviewAutomationControlInterruptedError", message, {
    reason: "interrupted",
  });

const normalizeDomain = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "")
    .replace(/^.*@/, "")
    .replace(/^\[([^\]]+)\](?::\d+)?$/, "[$1]")
    .replace(/^([^:]+):\d+$/, "$1")
    .replace(/^\*\./, "")
    .replace(/^\./, "");

const domainMatches = (hostname: string, domain: string): boolean =>
  hostname === domain || hostname.endsWith(`.${domain}`);

interface ParsedUrl {
  readonly protocol: string;
  readonly hostname: string;
}

const parseUrl = (value: string): ParsedUrl | null => {
  try {
    const url = new URL(value);
    return {
      protocol: url.protocol.replace(/:$/, "").toLowerCase(),
      hostname: url.hostname.toLowerCase(),
    };
  } catch {
    return null;
  }
};

export class PolicyGate {
  private paused = false;
  private authorizedContainerIds = new Set<string>();
  private denylist: readonly string[] = [];
  private allowlist: readonly string[] = [];

  constructor(initial: Partial<PolicyState> = {}) {
    this.apply(initial);
  }

  apply(state: Partial<PolicyState>): void {
    if (state.paused !== undefined) this.paused = state.paused;
    if (state.authorizedContainerIds !== undefined) {
      this.authorizedContainerIds = new Set(
        state.authorizedContainerIds.filter((id) => id.trim().length > 0),
      );
    }
    if (state.denylist !== undefined) {
      this.denylist = state.denylist.map(normalizeDomain).filter((domain) => domain.length > 0);
    }
    if (state.allowlist !== undefined) {
      this.allowlist = state.allowlist.map(normalizeDomain).filter((domain) => domain.length > 0);
    }
  }

  get isPaused(): boolean {
    return this.paused;
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
  }

  setAuthorizedContainerIds(ids: Iterable<string>): void {
    this.authorizedContainerIds = new Set([...ids].filter((id) => id.trim().length > 0));
  }

  authorizeContainer(cookieStoreId: string): void {
    if (cookieStoreId.trim().length > 0) this.authorizedContainerIds.add(cookieStoreId);
  }

  revokeContainer(cookieStoreId: string): void {
    this.authorizedContainerIds.delete(cookieStoreId);
  }

  isContainerAuthorized(cookieStoreId: string): boolean {
    return this.authorizedContainerIds.has(cookieStoreId);
  }

  authorizedContainerIdsList(): string[] {
    return [...this.authorizedContainerIds];
  }

  getUserDenylist(): string[] {
    return [...this.denylist];
  }

  getUserAllowlist(): string[] {
    return [...this.allowlist];
  }

  isUrlAllowed(url: string | null | undefined): boolean {
    try {
      this.checkUrl(url);
      return true;
    } catch {
      return false;
    }
  }

  checkUrl(url: string | null | undefined): void {
    if (url === null || url === undefined || url.trim().length === 0) return;
    const parsed = parseUrl(url);
    if (parsed === null) {
      throw executionError("The bridge only drives absolute http(s) URLs.", { urlBlocked: true });
    }
    if ((PROHIBITED_SCHEMES as readonly string[]).includes(parsed.protocol)) {
      throw executionError(
        `The bridge never drives ${parsed.protocol}: URLs. Use preview_handoff for this page.`,
        { urlBlocked: true, scheme: parsed.protocol },
      );
    }
    if (parsed.protocol !== "http" && parsed.protocol !== "https") {
      throw executionError(`The bridge only drives http(s) URLs, not ${parsed.protocol}:.`, {
        urlBlocked: true,
        scheme: parsed.protocol,
      });
    }
    if (
      (BUILT_IN_DENYLIST as readonly string[]).some((domain) =>
        domainMatches(parsed.hostname, domain),
      )
    ) {
      throw executionError(
        `The bridge never drives ${parsed.hostname}; it is a password manager or browser-account host.`,
        { urlBlocked: true, hostname: parsed.hostname },
      );
    }
    const userDenied = this.denylist.some((domain) => domainMatches(parsed.hostname, domain));
    const userAllowed = this.allowlist.some((domain) => domainMatches(parsed.hostname, domain));
    if (userDenied && !userAllowed) {
      throw executionError(`The user blocked ${parsed.hostname} for the browser bridge.`, {
        urlBlocked: true,
        hostname: parsed.hostname,
      });
    }
  }

  requireContainer(cookieStoreId: string | undefined): void {
    if (cookieStoreId === undefined) {
      throw executionError(
        "This request has no authorized browser container. Create and check the T3 Agent container in the extension popup.",
        { containerRequired: true },
      );
    }
    if (!this.authorizedContainerIds.has(cookieStoreId)) {
      throw executionError(
        "This browser container is not authorized for the bridge. Check it in the extension popup.",
        { containerUnauthorized: true },
      );
    }
  }

  /**
   * Runs before every bridge request. A tab's current URL is checked too, so a page the user
   * navigated to after a snapshot cannot be driven through the bridge.
   */
  checkRequest(input: {
    readonly operation: string;
    readonly url?: string | undefined;
    readonly containerId?: string | undefined;
    readonly currentUrl?: string | null | undefined;
  }): void {
    if (this.paused) {
      throw interruptedError("Agent operations are paused in the browser extension.");
    }
    if (input.operation === "open" || input.operation === "navigate") {
      this.checkUrl(input.url);
    }
    // Closing and navigating are the safe ways out of a page the user denylisted later.
    if (
      input.operation !== "close" &&
      input.operation !== "status" &&
      input.operation !== "navigate"
    ) {
      this.checkUrl(input.currentUrl);
    }
    if (input.containerId !== undefined) this.requireContainer(input.containerId);
  }
}
