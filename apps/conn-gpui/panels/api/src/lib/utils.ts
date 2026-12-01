import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

import type { ApiRequestDraft, KeyValueRow } from "@/types";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function newRowId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function formatNumber(value: number, digits: number): string {
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(value);
}

/** Native `format_ms` (`crates/conn-api-client/src/format.rs`): `4.27 ms`, `245 ms`, `30.2 s`. */
export function formatMs(value: number): string {
  if (value < 10) return `${formatNumber(value, 2)} ms`;
  if (value < 100) return `${formatNumber(value, 1)} ms`;
  if (value < 999.5) return `${formatNumber(value, 0)} ms`;
  const seconds = value / 1000;
  if (seconds < 9.995) return `${formatNumber(seconds, 2)} s`;
  if (seconds < 59.95) return `${formatNumber(seconds, 1)} s`;
  const rounded = Math.round(seconds);
  const minutes = Math.floor(rounded / 60);
  const rest = rounded % 60;
  return minutes < 60 && rest > 0 ? `${minutes} min ${rest} s` : `${formatNumber(minutes, 0)} min`;
}

/** Native `format_bytes`: `512 B`, `9.97 KB`, `1.50 MB`. */
export function formatBytes(value: number): string {
  const size = Math.abs(value);
  const sign = value < 0 ? "-" : "";
  if (size >= 1024 ** 3) return `${sign}${(size / 1024 ** 3).toFixed(2)} GB`;
  if (size >= 1024 ** 2) return `${sign}${(size / 1024 ** 2).toFixed(2)} MB`;
  if (size >= 1024) return `${sign}${(size / 1024).toFixed(2)} KB`;
  return `${sign}${size} B`;
}

/** Native `api_request_label`: `GET /api/users?page=2`, `GET New request` when empty. */
export function apiRequestLabel(request: Pick<ApiRequestDraft, "method" | "url">): string {
  let path = request.url.trim();
  try {
    const parsed = new URL(path);
    path = `${parsed.pathname}${parsed.search}`;
  } catch {
    // Keep a partial URL as typed.
  }
  return `${request.method} ${path || "New request"}`;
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
