import * as NodeUtil from "node:util";

export function sourceRebuildDiagnostics(output: string): string {
  const clean = NodeUtil.stripVTControlCharacters(output)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "")
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s"'`<>]+/giu, (value) => {
      try {
        const url = new URL(value);
        url.username = "";
        url.password = "";
        url.search = "";
        url.hash = "";
        return url.toString();
      } catch {
        return "[redacted URL]";
      }
    })
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/giu, "$1 [redacted]")
    .replace(
      /([\w-]*(?:token|password|passwd|secret|credential|api[-_]?key)[\w-]*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/giu,
      "$1[redacted]",
    );
  const marker = clean.lastIndexOf("[source-rebuild]");
  const summary = marker >= 0 ? clean.slice(marker).trim() : "";
  if (summary && !summary.startsWith("[source-rebuild] vp failed (")) {
    return summary.replace("[source-rebuild] ", "").slice(0, 2_000);
  }
  const body = (marker >= 0 ? clean.slice(0, marker) : clean).trim();
  const lines = body.split(/\r?\n/u);
  const diagnostic = lines.findIndex((line) => /\berror\b|\bfailed\b|ERR_[A-Z_]+/iu.test(line));
  const excerpt =
    diagnostic >= 0 ? lines.slice(Math.max(0, diagnostic - 1)).join("\n") : body.slice(-1_500);
  return [summary, excerpt].filter(Boolean).join("\n\n").slice(0, 2_000);
}
