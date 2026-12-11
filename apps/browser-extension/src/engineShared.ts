// Shared helpers and in-page probes reused by both CdpEngine (Chromium) and DomEngine (Firefox/Safari).

export const OWNED_TABS_SESSION_KEY = "t3_owned_tabs_v1";
export const SHARED_HANDOVER_THREAD_ID = "__t3_shared__";
export const MAX_SNAPSHOT_CHARS = 20_000;
export const MAX_SCREENSHOT_WIDTH = 1280;
export const DEFAULT_SCREENCAST_LEASE_MS = 30_000;

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "treeitem",
]);

export const LANDMARK_ROLES = new Set([
  "heading",
  "navigation",
  "main",
  "banner",
  "contentinfo",
  "dialog",
  "alertdialog",
  "form",
  "region",
  "search",
]);

export const sanitizeDataUrls = (text: string): string =>
  text.replace(/data:[^;\s"')]+;base64,[A-Za-z0-9+/=]{32,}/g, "data:<redacted>");

export const makeOpError = (
  _tag: string,
  message: string,
  detail?: unknown,
): { readonly _tag: string; readonly message: string; readonly detail?: unknown } => ({
  _tag,
  message,
  ...(detail === undefined ? {} : { detail }),
});

export const safeTabUpdate = async (
  tabId: number,
  props: { active?: boolean; autoDiscardable?: boolean; muted?: boolean },
): Promise<void> => {
  try {
    await chrome.tabs.update(tabId, props);
  } catch {
    // Firefox throws synchronously on unsupported properties like autoDiscardable.
  }
};

export const getTabStorageArea = (): chrome.storage.StorageArea =>
  chrome.storage.session ?? chrome.storage.local;

export const downscaleImageBase64 = async (
  dataBase64: string,
  mimeType: "image/png" | "image/jpeg",
  maxWidth: number,
  fallbackWidth = 1280,
  fallbackHeight = 800,
): Promise<{ readonly dataBase64: string; readonly width: number; readonly height: number }> => {
  const fallback = { dataBase64, width: fallbackWidth, height: fallbackHeight };
  if (typeof OffscreenCanvas === "undefined" || typeof createImageBitmap === "undefined") {
    return fallback;
  }
  try {
    const raw = atob(dataBase64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const blob = new Blob([bytes], { type: mimeType });
    const bitmap = await createImageBitmap(blob);
    try {
      const srcW = bitmap.width;
      const srcH = bitmap.height;
      if (srcW <= 0 || srcH <= 0) return fallback;
      if (srcW <= maxWidth) return { dataBase64, width: srcW, height: srcH };
      const dstW = maxWidth;
      const dstH = Math.max(1, Math.round((srcH * maxWidth) / srcW));
      const canvas = new OffscreenCanvas(dstW, dstH);
      const ctx = canvas.getContext("2d");
      if (!ctx) return { dataBase64, width: srcW, height: srcH };
      ctx.drawImage(bitmap, 0, 0, dstW, dstH);
      const outBlob = await canvas.convertToBlob({
        type: mimeType,
        ...(mimeType === "image/jpeg" ? { quality: 0.8 } : {}),
      });
      const buf = new Uint8Array(await outBlob.arrayBuffer());
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) {
        bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      }
      return { dataBase64: btoa(bin), width: dstW, height: dstH };
    } finally {
      bitmap.close();
    }
  } catch {
    return fallback;
  }
};

export interface AuthFormState {
  readonly url: string;
  readonly title: string;
  readonly hasPasswordField: boolean;
  readonly hasOtpField: boolean;
  readonly hasCredentialForm: boolean;
  readonly isAuthUrl: boolean;
}

/** Self-contained page probe (runs via executeScript or CDP Runtime.evaluate). */
export function inspectAuthFormInPage(): AuthFormState {
  const isVisible = (el: HTMLInputElement | null): el is HTMLInputElement => {
    if (!el || el.disabled || el.readOnly) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 4 && r.height > 4;
  };
  const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
  const hasPasswordField = inputs.some((el) => (el.type || "").toLowerCase() === "password");
  const hasOtpField = inputs.some((el) => {
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const idName = `${el.name || ""} ${el.id || ""}`.toLowerCase();
    return (
      ac.includes("one-time-code") ||
      /(^|[^a-z])(otp|totp|2fa|mfa|passcode|verification.?code)([^a-z]|$)/i.test(idName)
    );
  });
  const url = location.href || "";
  const host = (location.hostname || "").toLowerCase();
  const pathAndQuery = (location.pathname || "") + (location.search || "");
  const isAuthUrl =
    /^(accounts|login|signin|auth|sso|id)\./i.test(host) ||
    /(\/|^|[?&])(login|log-in|signin|sign-in|auth|oauth|sso|challenge|2fa|mfa|verify|otp|two-factor|checkpoint|session|consent)(\/|\b|$)/i.test(
      pathAndQuery,
    );
  const hasLoginInput = inputs.some((el) => {
    const t = (el.type || "").toLowerCase();
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    const idName = `${el.name || ""} ${el.id || ""}`.toLowerCase();
    return (
      t === "email" ||
      ac.includes("username") ||
      ac.includes("webauthn") ||
      /(user|email|login|account|identifier)/i.test(idName)
    );
  });
  return {
    url,
    title: document.title || "",
    hasPasswordField,
    hasOtpField,
    hasCredentialForm: hasPasswordField || hasOtpField || (isAuthUrl && hasLoginInput),
    isAuthUrl,
  };
}

/** Focuses the primary credential/OTP input and returns its viewport point for trusted clicks. */
export function focusCredentialFieldInPage(): { readonly x: number; readonly y: number } | null {
  const isVisible = (el: HTMLInputElement | null): el is HTMLInputElement => {
    if (!el || el.disabled || el.readOnly) return false;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 8 && r.height > 8;
  };
  const inputs = Array.from(document.querySelectorAll("input")).filter(isVisible);
  const isEmpty = (el: HTMLInputElement) => !el.value || el.value.trim().length === 0;
  const pick = (pred: (el: HTMLInputElement) => boolean) =>
    inputs.find((el) => isEmpty(el) && pred(el)) || inputs.find(pred);
  const target =
    pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("one-time-code")) ||
    pick((el) => (el.getAttribute("autocomplete") || "").toLowerCase().includes("webauthn")) ||
    pick((el) => {
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      const t = (el.type || "").toLowerCase();
      const idName = `${el.name || ""} ${el.id || ""}`.toLowerCase();
      return (
        t === "email" || ac.includes("username") || /(user|email|login|identifier)/i.test(idName)
      );
    }) ||
    pick((el) => (el.type || "").toLowerCase() === "password");
  if (!target) return null;
  target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
  const r = target.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return null;
  return {
    x: Math.round(r.left + Math.min(r.width * 0.5, 48)),
    y: Math.round(r.top + r.height * 0.5),
  };
}

export const AUTH_FORM_INSPECT_EXPRESSION = `(${inspectAuthFormInPage.toString()})()`;
export const FOCUS_CREDENTIAL_FIELD_EXPRESSION = `(${focusCredentialFieldInPage.toString()})()`;

export const findTargetWindowId = async (incognito: boolean): Promise<number | undefined> => {
  try {
    const lastFocused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (lastFocused?.id !== undefined && Boolean(lastFocused.incognito) === incognito) {
      return lastFocused.id;
    }
  } catch {
    // ignore
  }
  try {
    const all = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const matching = all.find(
      (win) => win.id !== undefined && Boolean(win.incognito) === incognito,
    );
    if (matching?.id !== undefined) return matching.id;
  } catch {
    // ignore
  }
  return undefined;
};

const normalizeWwwOrigin = (raw: string): string => {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.hostname.replace(/^www\./i, "")}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return raw;
  }
};

export const isOriginAllowedByLists = (
  origin: string,
  autoAllowOrigins: boolean,
  tabAllowedOrigins: Iterable<string>,
  envAllowedOrigins: Iterable<string>,
): boolean => {
  if (autoAllowOrigins) return true;
  const normalized = normalizeWwwOrigin(origin);
  for (const allowed of tabAllowedOrigins) {
    if (allowed === origin || normalizeWwwOrigin(allowed) === normalized) return true;
  }
  for (const allowed of envAllowedOrigins) {
    if (allowed === origin || normalizeWwwOrigin(allowed) === normalized) return true;
  }
  return false;
};
