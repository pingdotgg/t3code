function dataFromNotificationResponse(response: unknown): Record<string, unknown> | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const content = (request as { readonly content?: unknown }).content;
  if (typeof content !== "object" || content === null) {
    return null;
  }
  const data = (content as { readonly data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;
}

function identifierFromNotificationResponse(response: unknown): string | null {
  if (typeof response !== "object" || response === null) {
    return null;
  }
  const notification = (response as { readonly notification?: unknown }).notification;
  if (typeof notification !== "object" || notification === null) {
    return null;
  }
  const request = (notification as { readonly request?: unknown }).request;
  if (typeof request !== "object" || request === null) {
    return null;
  }
  const identifier = (request as { readonly identifier?: unknown }).identifier;
  return typeof identifier === "string" ? identifier : null;
}

function encodeThreadDeepLink(input: {
  readonly environmentId: string;
  readonly threadId: string;
}): string | null {
  if (input.environmentId.length === 0 || input.threadId.length === 0) {
    return null;
  }
  try {
    return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
  } catch {
    return null;
  }
}

function encodeBotDeepLink(input: {
  readonly environmentId?: string;
  readonly supervision: boolean;
}): string | null {
  if (input.environmentId === undefined) {
    return input.supervision ? "/bot/supervision" : "/bot";
  }
  if (input.environmentId.length === 0) return null;
  try {
    const environmentId = encodeURIComponent(input.environmentId);
    return input.supervision ? `/bot/supervision/${environmentId}` : `/bot/${environmentId}`;
  } catch {
    return null;
  }
}

function normalizeThreadDeepLink(value: string): string | null {
  if (
    value.trim() !== value ||
    value.startsWith("//") ||
    value.includes("?") ||
    value.includes("#")
  ) {
    return null;
  }

  const parts = value.split("/");
  if (parts[0] !== "") return null;
  if (parts[1] === "threads") {
    if (parts.length !== 4) return null;
    try {
      return encodeThreadDeepLink({
        environmentId: decodeURIComponent(parts[2] ?? ""),
        threadId: decodeURIComponent(parts[3] ?? ""),
      });
    } catch {
      return null;
    }
  }
  if (parts[1] === "bot") {
    if (parts.length === 2) return encodeBotDeepLink({ supervision: false });
    if (parts.length === 3) {
      if (parts[2] === "supervision") return encodeBotDeepLink({ supervision: true });
      try {
        return encodeBotDeepLink({
          supervision: false,
          environmentId: decodeURIComponent(parts[2] ?? ""),
        });
      } catch {
        return null;
      }
    }
    if (parts.length === 4 && parts[2] === "supervision") {
      try {
        return encodeBotDeepLink({
          supervision: true,
          environmentId: decodeURIComponent(parts[3] ?? ""),
        });
      } catch {
        return null;
      }
    }
    return null;
  }
  return null;
}

function botDeepLinkOnScreen(pathname: string): string | null {
  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments[0] !== "bot") return null;
  if (segments[1] === "supervision") {
    if (segments.length === 2) return "/bot/supervision";
    if (segments.length === 3) return `/bot/supervision/${segments[2]}`;
    return null;
  }
  if (segments.length === 1) return "/bot";
  if (segments.length === 2) return `/bot/${segments[1]}`;
  return null;
}

export function threadDeepLinkOnScreen(pathname: string): string | null {
  const match = /^\/threads\/([^/]+)\/([^/]+)(?:\/|$)/.exec(pathname);
  if (match?.[1] && match[2]) {
    return `/threads/${match[1]}/${match[2]}`;
  }
  return botDeepLinkOnScreen(pathname);
}

export function extractAgentNotificationDeepLink(response: unknown): string | null {
  const data = dataFromNotificationResponse(response);
  const deepLink = data?.deepLink;
  if (typeof deepLink === "string") {
    const normalizedDeepLink = normalizeThreadDeepLink(deepLink);
    if (normalizedDeepLink) {
      return normalizedDeepLink;
    }
  }

  const environmentId = data?.environmentId;
  const threadId = data?.threadId;
  if (typeof environmentId === "string" && typeof threadId === "string") {
    return encodeThreadDeepLink({ environmentId, threadId });
  }
  return null;
}

export function routeAgentNotificationResponseOnce(input: {
  readonly handledResponseIds: Set<string>;
  readonly response: unknown;
  readonly navigate: (deepLink: string) => void;
}): void {
  const responseId = identifierFromNotificationResponse(input.response);
  if (responseId && input.handledResponseIds.has(responseId)) {
    return;
  }
  const deepLink = extractAgentNotificationDeepLink(input.response);
  if (deepLink) {
    input.navigate(deepLink);
  }
  if (responseId) {
    input.handledResponseIds.add(responseId);
  }
}
