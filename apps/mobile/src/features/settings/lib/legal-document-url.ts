const DOCUMENTS_BASE_URL = "https://github.com/ElCabrii/CabriCode/blob/main/";

export const LEGAL_URL = `${DOCUMENTS_BASE_URL}LICENSE`;

const ALLOWED_LEGAL_DOCUMENT_URLS = [
  LEGAL_URL,
  `${DOCUMENTS_BASE_URL}docs/user/telemetry.md`,
  `${DOCUMENTS_BASE_URL}TRADEMARK.md`,
  `${DOCUMENTS_BASE_URL}SECURITY.md`,
] as const;

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

const ALLOWED_LEGAL_DOCUMENT_IDENTITIES = new Set(
  ALLOWED_LEGAL_DOCUMENT_URLS.map(webDocumentIdentity).filter(
    (value): value is string => value !== null,
  ),
);

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  return identity !== null && ALLOWED_LEGAL_DOCUMENT_IDENTITIES.has(identity);
}
