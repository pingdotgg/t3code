import { useGT } from "gt-react";

/** The host's "could not be reached" answer, from this app's server or the browser page. */
export function isUnreachableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { readonly code?: unknown }).code === "unreachable"
  );
}

/** What a member can check when their message could not reach the group owner's computer. */
export function LanGroupUnreachableHelp() {
  const gt = useGT();
  return (
    <div
      role="alert"
      className="flex flex-col gap-1 rounded-xl border border-warning/40 bg-warning-surface px-3 py-2 text-xs text-foreground"
    >
      <p className="font-medium">
        {gt(
          "Could not reach the group owner's computer. Your message was not sent; it is still here to send again.",
        )}
      </p>
      <p>{gt("This usually means one of these:")}</p>
      <ul className="list-disc ps-4">
        <li>{gt("Your computer is on a different Wi-Fi or network than the owner's.")}</li>
        <li>{gt("A VPN or proxy is on, so the connection goes somewhere else.")}</li>
        <li>
          {gt(
            "The Wi-Fi keeps devices from reaching each other, as many guest and office networks do.",
          )}
        </li>
        <li>{gt("The owner's computer is asleep, or T3 Code is closed on it.")}</li>
      </ul>
      <p>
        {gt(
          "To check, open the group's invite link in a browser on this computer. If the page does not open either, the two computers cannot reach each other on this network.",
        )}
      </p>
    </div>
  );
}
