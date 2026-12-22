import { rawAsset } from "../rawAsset.ts";

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );

const template = rawAsset("auth/mcpOAuthError.raw.html");

export function renderErrorPage(description: string): string {
  return template.replace("__description__", () => escapeHtml(description));
}
