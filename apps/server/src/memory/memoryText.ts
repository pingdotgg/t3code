export const normalizeMemory = (text: string) =>
  text.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
export const sensitive =
  /(?:\b(?:bearer|basic)\s+\S+|(?:token|password|authorization|api[_-]?key|secret|비밀번호|인증키|토큰)\s*[:=]|-----BEGIN [^\n]*PRIVATE KEY-----|(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}|https?:\/\/[^\s/]+:[^\s/]+@|[\w-]{40,})/iu;
export const validMemory = (text: string) =>
  text.length > 0 && text.length <= 4096 && !sensitive.test(text.normalize("NFKC"));
