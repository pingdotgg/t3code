let desktopBearerTokenPromise: Promise<string> | null = null;
let replacing = false;
let replacedAutomatically = false;

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  if (typeof window === "undefined") {
    return Promise.resolve(null);
  }
  const bridge = window.desktopBridge;
  if (!bridge) {
    return Promise.resolve(null);
  }

  desktopBearerTokenPromise ??= bridge.getLocalEnvironmentBearerToken().catch((error) => {
    desktopBearerTokenPromise = null;
    throw error;
  });
  return desktopBearerTokenPromise;
}

/**
 * Makes later reads wait for a token other than the one the backend refused. Without a user
 * request it does so once: each sign-in revokes the backend's other desktop session, so two
 * running copies of the app would keep signing each other out.
 */
export function replaceRefusedDesktopPrimaryBearerToken(requested: boolean): boolean {
  const bridge = window.desktopBridge;
  const refused = desktopBearerTokenPromise;
  if (!bridge || refused === null || replacing || (!requested && replacedAutomatically)) {
    return false;
  }
  replacing = true;
  replacedAutomatically ||= !requested;
  const replacement = refused
    .then((token) => bridge.getLocalEnvironmentBearerToken(token))
    .catch((error) => {
      desktopBearerTokenPromise = null;
      throw error;
    })
    .finally(() => {
      replacing = false;
    });
  // The connection attempt reads the failure; without one it must not surface as unhandled.
  replacement.catch(() => undefined);
  desktopBearerTokenPromise = replacement;
  return true;
}

export function __resetDesktopPrimaryAuthForTests(): void {
  desktopBearerTokenPromise = null;
  replacing = false;
  replacedAutomatically = false;
}
