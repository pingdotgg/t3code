import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

import type { ApiRequestDraft, KeyValueRow } from "@/types";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function newRowId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0 ms";
  if (ms < 1) return `${ms.toFixed(1)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 2 : 1)} MB`;
}

export function apiRequestLabel(request: Pick<ApiRequestDraft, "method" | "url">): string {
  let path = request.url.trim();
  try {
    const parsed = new URL(path);
    const shortPath = `${parsed.pathname}${parsed.search}`;
    path = shortPath === "/" ? parsed.host : shortPath;
  } catch {
    // Keep partial URL as typed.
  }
  return path || "New request";
}

export function methodColorClass(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return "text-success-foreground";
    case "POST":
      return "text-info-foreground";
    case "PUT":
    case "PATCH":
      return "text-warning-foreground";
    case "DELETE":
      return "text-destructive-foreground";
    default:
      return "text-muted-foreground";
  }
}

export function parseQueryParamsFromUrl(rawUrl: string): KeyValueRow[] {
  const queryStart = rawUrl.indexOf("?");
  if (queryStart === -1) return [];
  const hashStart = rawUrl.indexOf("#", queryStart);
  const query =
    hashStart === -1 ? rawUrl.slice(queryStart + 1) : rawUrl.slice(queryStart + 1, hashStart);
  if (!query) return [];

  const params = new URLSearchParams(query);
  const rows: KeyValueRow[] = [];
  params.forEach((value, name) => {
    rows.push({ id: newRowId(), name, value, enabled: true });
  });
  return rows;
}

export function applyQueryParamsToUrl(rawUrl: string, params: readonly KeyValueRow[]): string {
  const hashStart = rawUrl.indexOf("#");
  const hash = hashStart === -1 ? "" : rawUrl.slice(hashStart);
  const withoutHash = hashStart === -1 ? rawUrl : rawUrl.slice(0, hashStart);
  const queryStart = withoutHash.indexOf("?");
  const base = queryStart === -1 ? withoutHash : withoutHash.slice(0, queryStart);

  const search = new URLSearchParams();
  for (const row of params) {
    if (row.enabled && row.name.trim() !== "") {
      search.append(row.name.trim(), row.value);
    }
  }
  const encoded = search.toString();
  return `${base}${encoded ? `?${encoded}` : ""}${hash}`;
}
