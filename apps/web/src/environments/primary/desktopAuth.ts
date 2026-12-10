let cachedToken: string | null = null;
let inFlight: Promise<string> | null = null;
let inFlightRejected: string | undefined;

function loadDesktopPrimaryBearerToken(rejectedToken?: string): Promise<string | null> {
  if (typeof window === "undefined" || !window.desktopBridge) {
    return Promise.resolve(null);
  }
  if (cachedToken !== null && cachedToken !== rejectedToken) {
    return Promise.resolve(cachedToken);
  }
  if (inFlight !== null && (rejectedToken === undefined || inFlightRejected === rejectedToken)) {
    return inFlight;
  }
  if (cachedToken === rejectedToken) {
    cachedToken = null;
  }
  inFlightRejected = rejectedToken;
  const req = (
    rejectedToken === undefined
      ? window.desktopBridge.getLocalEnvironmentBearerToken()
      : window.desktopBridge.getLocalEnvironmentBearerToken({ rejectedToken })
  ).then(
    (token) => {
      if (inFlight === req) {
        inFlight = null;
        cachedToken = token;
      }
      return token;
    },
    (error) => {
      if (inFlight === req) {
        inFlight = null;
      }
      throw error;
    },
  );
  inFlight = req;
  return req;
}

export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  return loadDesktopPrimaryBearerToken();
}

export function refreshDesktopPrimaryBearerToken(rejectedToken: string): Promise<string | null> {
  return loadDesktopPrimaryBearerToken(rejectedToken);
}

export function __resetDesktopPrimaryAuthForTests(): void {
  cachedToken = null;
  inFlight = null;
  inFlightRejected = undefined;
}
