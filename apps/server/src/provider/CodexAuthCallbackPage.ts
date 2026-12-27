import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { rawAsset } from "../rawAsset.ts";

const template = rawAsset("provider/codexAuthCallback.raw.html");

export const codexAuthReturnUrl = providerAuthReturnUrl;

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

export function codexAuthCallbackPage(
  success: boolean,
  returnUrl: string | undefined,
  nonce: string,
) {
  const destination = codexAuthReturnUrl(returnUrl);
  const title = success ? "You're signed in" : "Sign-in couldn't finish";
  const description = success
    ? destination
      ? "Returning to CabriCode. You're ready to continue."
      : "Return to CabriCode to continue. You can close this tab."
    : "Return to CabriCode and try signing in again.";
  const values: Record<string, string> = {
    title: escapeHtml(title),
    description,
    nonce: escapeHtml(nonce),
    status: success ? "success" : "failure",
    icon: success ? "m5 12 4 4L19 6" : "m6 6 12 12M6 18 18 6",
    refresh:
      success && destination
        ? `<meta http-equiv="refresh" content="1;url=${escapeHtml(destination)}">`
        : "",
    link: destination ? `<a href="${escapeHtml(destination)}">Return to CabriCode</a>` : "",
  };
  return template.replace(/__([a-z]+)__/g, (_, key: string) => values[key]!);
}
