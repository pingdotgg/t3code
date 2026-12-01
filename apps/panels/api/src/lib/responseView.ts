import { prettyJson } from "@/lib/jsonFormat";
import { formatBytes, formatMs } from "@/lib/utils";
import type { ApiResponsePayload } from "@/types";

// Port of `crates/conn-api-client/src/response_view.rs`, the native panel's response pane.

export const IDLE_TEXT = "Send the request to see the response.";
export const SENDING_TEXT = "Sending…";
export const TRUNCATED_NOTICE = "The body is larger than 20 MB; the panel shows the first 20 MB.";

export type BadgeVariant = "success" | "info" | "warning" | "error";

export function statusVariant(status: number): BadgeVariant {
  if (status >= 500) return "error";
  if (status >= 400) return "warning";
  if (status >= 300) return "info";
  return "success";
}

export interface ResponseSummary {
  readonly status: number;
  readonly variant: BadgeVariant;
  readonly duration: string;
  readonly size: string;
}

/** The status line, or `null` for a failed response (it shows the error notice instead). */
export function responseSummary(response: ApiResponsePayload): ResponseSummary | null {
  if (response.error !== null) return null;
  return {
    status: response.status,
    variant: statusVariant(response.status),
    duration: formatMs(response.durationMs),
    size: formatBytes(response.size),
  };
}

export function responseNotices(response: ApiResponsePayload): string[] {
  const notices: string[] = [];
  if (response.error !== null) notices.push(response.error);
  if (response.truncated) notices.push(TRUNCATED_NOTICE);
  return notices;
}

/** Re-indented JSON (values and key order exactly as received) when the body is JSON, the
 * text as sent otherwise. */
export function formatResponseBody(response: ApiResponsePayload): string {
  if (response.bodyEncoding === "base64") {
    return `Binary response (${formatBytes(response.size)}). The panel shows text bodies only.`;
  }
  const text = response.body;
  const contentType = response.headers.find(
    (header) => header.name.toLowerCase() === "content-type",
  );
  const looksJson = contentType?.value.includes("json") || /^\s*[[{]/.test(text);
  if (!looksJson) return text;
  return prettyJson(text) ?? text;
}

/** The body pane's text: the formatted body, or a muted note when the response has none. */
export function responseBodyContent(response: ApiResponsePayload): {
  readonly text: string;
  readonly empty: boolean;
} {
  const body = formatResponseBody(response);
  const empty = body === "" && response.error === null;
  if (!empty) return { text: body, empty };
  const status = `${response.status} ${response.statusText}`.trimEnd();
  return { text: `${status}: the response has no body.`, empty };
}
