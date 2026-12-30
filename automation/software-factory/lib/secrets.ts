// The factory's secrets, tried in order: environment variables, the JSON file at
// SOFTWARE_FACTORY_SECRETS_FILE (refused unless only its owner, the running user, can read it),
// then on macOS only the Keychain. A secret reaches only the step that uses it; steps never
// return or log one.

export type SecretName =
  | { readonly kind: "trusphere"; readonly host: string }
  | { readonly kind: "webhook" };

export interface SecretSources {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: string;
  readonly readFile: (path: string) => Promise<string>;
  /** The file's `stat()` mode bits and owner. */
  readonly stat: (path: string) => Promise<{ readonly mode: number; readonly uid: number }>;
  /** The running user's id (`process.getuid()`), or `null` where there is none (Windows). */
  readonly uid: number | null;
  /** `security find-generic-password …` output, or `null` when there is no such item. */
  readonly keychain: (service: string, account: string | null) => Promise<string | null>;
}

export const KEYCHAIN_SERVICE = "the-hub-software-factory";
export const KEYCHAIN_WEBHOOK_SERVICE = "the-hub-software-factory-webhook";

/** `trusphere.trulyfreehome.com` → `SOFTWARE_FACTORY_TRUSPHERE_KEY__TRUSPHERE_TRULYFREEHOME_COM`. */
export const envNameFor = (secret: SecretName) =>
  secret.kind === "webhook"
    ? "SOFTWARE_FACTORY_WEBHOOK_SECRET"
    : `SOFTWARE_FACTORY_TRUSPHERE_KEY__${secret.host.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

const describe = (secret: SecretName) =>
  secret.kind === "webhook"
    ? "the TruSphere webhook secret"
    : `the TruSphere key for ${secret.host}`;

export const readSecret = async (secret: SecretName, sources: SecretSources): Promise<string> => {
  const fromEnv = sources.env[envNameFor(secret)]?.trim();
  if (fromEnv) return fromEnv;

  const file = sources.env["SOFTWARE_FACTORY_SECRETS_FILE"]?.trim();
  if (file) {
    const { mode, uid } = await sources.stat(file);
    if ((mode & 0o044) !== 0) {
      throw new Error(
        `${file} can be read by other users; run chmod 600 on it before the factory uses it.`,
      );
    }
    if (sources.uid !== null && uid !== sources.uid) {
      throw new Error(`${file} is owned by another user; the factory's own user must own it.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await sources.readFile(file));
    } catch {
      throw new Error(`${file} is not JSON.`);
    }
    const value =
      secret.kind === "webhook"
        ? (parsed as { webhookSecret?: unknown } | null)?.webhookSecret
        : (parsed as { trusphere?: Record<string, unknown> } | null)?.trusphere?.[secret.host];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }

  if (sources.platform === "darwin") {
    const value =
      secret.kind === "webhook"
        ? await sources.keychain(KEYCHAIN_WEBHOOK_SERVICE, null)
        : await sources.keychain(KEYCHAIN_SERVICE, secret.host);
    if (value !== null && value.trim() !== "") return value.trim();
  }

  throw new Error(
    `The factory has no ${describe(secret)}. Set ${envNameFor(secret)}` +
      (file ? ` or add it to ${file}` : " or SOFTWARE_FACTORY_SECRETS_FILE") +
      `${sources.platform === "darwin" ? ", or add it to the Keychain" : ""}.`,
  );
};
