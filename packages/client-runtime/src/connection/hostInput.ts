import { parseUrl } from "@t3tools/shared/url";
import { msg } from "gt-i18n";
import { deadlineAfter } from "../clock.ts";

// Inspect the typed authority before URL parsing expands e.g. 192.168.1 to 192.168.0.1.
// Only describe the possible destination. SSH may resolve the original text as an alias.
export function abbreviatedIpv4(input: string) {
  const authority = input
    .trim()
    .replace(/^(?:[a-z][a-z\d+.-]*:)?\/\//iu, "")
    .split(/[/\\?#]/u, 1)[0]!;
  const host = authority
    .slice(authority.lastIndexOf("@") + 1)
    .replace(/:\d*$/u, "")
    .replace(/^\[(.+)\]$/u, "$1")
    .trim();
  if (!/^(?:0x[\da-f]+|\d+)(?:\.(?:0x[\da-f]+|\d+)){0,3}\.?$/iu.test(host)) return null;
  const url = parseUrl(`http://${host}`);
  return url && url.hostname !== host.replace(/\.$/u, "") ? { host, address: url.hostname } : null;
}

// Start from the origin so the display value never includes credentials or a pairing token.
export function pairingHostForDisplay(input: string, url: URL): string {
  const abbreviation = abbreviatedIpv4(input);
  return abbreviation?.address === url.hostname
    ? url.origin.replace(url.hostname, abbreviation.host)
    : url.origin;
}

// Native text fields report the updated value without a paste event.
export function nativeHostWarningDeadline(previous: string, next: string): number | null {
  return hostWarningDeadline(next.length - previous.length > 1);
}

export function hostWarningDeadline(pasted: boolean): number | null {
  return pasted ? null : deadlineAfter(500);
}

export function hostExpansionWarning(input: string) {
  const abbreviation = abbreviatedIpv4(input);
  return abbreviation
    ? msg`This address may resolve to ${{ address: abbreviation.address }}.`
    : null;
}
