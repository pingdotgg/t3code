import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  DesktopLogin,
  type DesktopPasswordAction,
  type DesktopPasswordResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const decodeLink = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      login: DesktopLogin,
      revision: Schema.String,
    }),
  ),
);

interface LocalDevice {
  focused(): boolean;
  get(): Promise<string | null>;
  set(value: string): Promise<void>;
  forget(): Promise<void>;
  confirm(label: string): Promise<boolean>;
  resolve(account: string, reference: string): Promise<string>;
}

export async function performLocalPassword(
  { action }: DesktopPasswordAction,
  device: LocalDevice,
): Promise<DesktopPasswordResult> {
  const cancelled = { type: "cancelled" } as const;
  if (!device.focused()) return cancelled;
  if (action.type === "forget") {
    await device.forget();
    return { type: "empty" };
  }
  if (action.type === "link") {
    const revision = SecureRandom.uuidV4Unsafe();
    await device.set(JSON.stringify({ login: action.login, revision }));
    return { type: "linked", label: action.login.label, revision };
  }
  const stored = await device.get();
  if (!stored) return { type: "empty" };
  const { login, revision } = decodeLink(stored);
  if (action.type === "status") return { type: "linked", label: login.label, revision };
  if (action.revision !== revision || !device.focused() || !(await device.confirm(login.label)))
    return cancelled;
  if ((await device.get()) !== stored || !device.focused()) return cancelled;
  const value = await device.resolve(login.account, `op://${login.vault}/${login.item}/password`);
  if ((await device.get()) !== stored || !device.focused()) return cancelled;
  return { type: "filled", value };
}
