export function isUpstreamT3Host(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return ["t3.codes", "t3.chat", "t3coderelay.com"].some(
    (domain) => host === domain || host.endsWith("." + domain),
  );
}

export function isUpstreamT3Url(value: string): boolean {
  try {
    return isUpstreamT3Host(new URL(value).hostname);
  } catch {
    return false;
  }
}
