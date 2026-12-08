/**
 * A local vault entry. The whole credential is encrypted as one value; an entry saved before
 * credentials existed is a bare secret, read back as its password.
 */
export interface VaultCredential {
  readonly username: string;
  readonly password: string;
  readonly url: string;
  readonly notes: string;
}

const FORMAT = "noeharness.credential.v1";

export function encodeVaultCredential(credential: VaultCredential): string {
  return JSON.stringify({ format: FORMAT, ...credential });
}

export function decodeVaultCredential(value: string): VaultCredential {
  const bare = { username: "", password: value, url: "", notes: "" };
  if (!value.startsWith("{")) return bare;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null) return bare;
    const record = parsed as Record<string, unknown>;
    if (record.format !== FORMAT) return bare;
    const text = (key: keyof VaultCredential) =>
      typeof record[key] === "string" ? (record[key] as string) : "";
    return {
      username: text("username"),
      password: text("password"),
      url: text("url"),
      notes: text("notes"),
    };
  } catch {
    return bare;
  }
}

const PASSWORD_FIELD = /pass|secret|token|key|pin|mot de passe/iu;
const USERNAME_FIELD = /user|login|e-?mail|account|identifi|compte/iu;
const URL_FIELD = /url|host|site|domain|endpoint/iu;
const NOTES_FIELD = /note/iu;

/** Values for a secret request card's inputs, matched by field name and label. */
export function vaultCredentialValues(
  inputs: ReadonlyArray<{ readonly key: string; readonly label: string }>,
  credential: VaultCredential,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const input of inputs) {
    const name = `${input.key} ${input.label}`;
    values[input.key] = PASSWORD_FIELD.test(name)
      ? credential.password
      : USERNAME_FIELD.test(name)
        ? credential.username
        : URL_FIELD.test(name)
          ? credential.url
          : NOTES_FIELD.test(name)
            ? credential.notes
            : credential.password;
  }
  return values;
}
