const ansiPattern = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;

export function stripAnsi(text: string): string {
  return text.replace(ansiPattern, "");
}

/** Keeps the start and end of long output, which is where useful errors live. */
export function shorten(text: string, limit = 4000): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.4);
  return `${text.slice(0, head)}\n… ${text.length - limit} characters omitted …\n${text.slice(-(limit - head))}`;
}

const IGNORED_VALUES = new Set(["null", "true", "false"]);
const CREDENTIAL_KEY = /PASSWORD|TOKEN|SECRET|KEY|WEBHOOK|AUTH/;
const ASSIGNMENT =
  /\b(password|passwd|token|secret|config_key|app_key)(\s*[=:]\s*)(?!\[redacted\])[^\s,"']+/gi;

/** Credential values collected from the source checkout, removed from anything shown or stored. */
export interface Redactor {
  readonly add: (values: Iterable<string | undefined>) => void;
  /** Adds every value whose key looks like a credential. */
  readonly addFromEnv: (values: Readonly<Record<string, string>>) => void;
  readonly scrub: (text: string, options?: { readonly stripAnsi?: boolean }) => string;
}

export function makeRedactor(): Redactor {
  let secrets: string[] = [];
  const add = (values: Iterable<string | undefined>) => {
    const next = new Set(secrets);
    for (const value of values)
      if (value !== undefined && value.length >= 4 && !IGNORED_VALUES.has(value)) next.add(value);
    // Longest first, so a secret that contains another is removed whole.
    secrets = [...next].toSorted((a, b) => b.length - a.length);
  };
  return {
    add,
    addFromEnv: (values) =>
      add(
        Object.entries(values)
          .filter(([key]) => CREDENTIAL_KEY.test(key))
          .map(([, value]) => value),
      ),
    scrub: (text, options = {}) => {
      let result = options.stripAnsi ? stripAnsi(text) : text;
      result = result.replace(/\r(?!\n)/g, "\n");
      for (const secret of secrets) result = result.split(secret).join("[redacted]");
      return result.replace(ASSIGNMENT, "$1$2[redacted]");
    },
  };
}
