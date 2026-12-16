// `URL.parse` and `URL.canParse` are missing before Safari 17/18, and client code ships unpolyfilled.
export function parseUrl(value: string, base?: string): URL | null {
  try {
    return new URL(value, base);
  } catch {
    return null;
  }
}

export const desktopLinkSchemes = (development: boolean) =>
  development ? (["aegiscode-dev", "t3code-dev"] as const) : (["aegiscode", "t3code"] as const);

export const isAppLinkProtocol = (protocol: string): boolean =>
  /^(?:aegiscode(?:-dev)?|t3code(?:-[a-z]+)?):$/u.test(protocol);
