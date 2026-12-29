// oxlint-disable-next-line effecttsgo/node-builtin-import -- Electron account selection is synchronous and IDs must stay in main.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";

const errSecItemNotFound = -25300;

class KeychainError extends Schema.TaggedError<KeychainError>()("KeychainError", {
  operation: Schema.Literals(["SecItemCopyMatching", "SecItemDelete"]),
  status: Schema.UndefinedOr(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `${this.operation} failed (OSStatus ${this.status ?? "unavailable"}).`;
  }
}

export const fingerprint = (id: Buffer) => NodeCrypto.createHash("sha256").update(id).digest("hex");

// Only the signed main process has the WebAuthn access group. Never request
// key data or key references, and keep Chromium's credential IDs in main.
async function withKeychain<A>(
  group: string,
  run: (api: {
    list: () => Promise<Array<{ id: Buffer; created: number | null }>>;
    remove: (id: Buffer) => Promise<void>;
  }) => Promise<A>,
) {
  if (!/^[A-Za-z0-9.-]+\.webauthn$/u.test(group)) throw new Error("Invalid access group");
  const koffi = await import("koffi");
  const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
  const security = koffi.load("/System/Library/Frameworks/Security.framework/Security");
  const constant = (name: string): bigint => koffi.decode(security.symbol(name), "void *");
  const release = cf.func("void CFRelease(void *)");
  const string = cf.func("void *CFStringCreateWithCString(void *, const char *, uint32_t)");
  const data = cf.func("void *CFDataCreate(void *, const uint8_t *, long)");
  const dictionary = cf.func(
    "void *CFDictionaryCreate(void *, void **, void **, long, void *, void *)",
  );
  const count = cf.func("long CFArrayGetCount(void *)");
  const at = cf.func("void *CFArrayGetValueAtIndex(void *, long)");
  const get = cf.func("void *CFDictionaryGetValue(void *, void *)");
  const equal = cf.func("bool CFEqual(void *, void *)");
  const type = cf.func("unsigned long CFGetTypeID(void *)");
  const dataType = cf.func("unsigned long CFDataGetTypeID()")();
  const dateType = cf.func("unsigned long CFDateGetTypeID()")();
  const date = cf.func("double CFDateGetAbsoluteTime(void *)");
  const length = cf.func("long CFDataGetLength(void *)");
  const range = koffi.struct({ location: "long", length: "long" });
  const copyBytes = cf.func("CFDataGetBytes", "void", ["void *", range, "uint8_t *"]);
  const copy = security.func("int32_t SecItemCopyMatching(void *, _Out_ void **)");
  const remove = security.func("int32_t SecItemDelete(void *)");
  const owned: bigint[] = [];
  const own = (value: bigint | null) => {
    if (!value) throw new Error("Invalid Keychain result");
    owned.push(value);
    return value;
  };
  try {
    const yes: bigint = koffi.decode(cf.symbol("kCFBooleanTrue"), "void *");
    const access = own(string(null, group, 0x08000100)); // kCFStringEncodingUTF8
    const query = (extra: Record<string, bigint>) => {
      const fields = {
        kSecUseDataProtectionKeychain: yes,
        kSecClass: constant("kSecClassKey"),
        kSecAttrKeyClass: constant("kSecAttrKeyClassPrivate"),
        kSecAttrTokenID: constant("kSecAttrTokenIDSecureEnclave"),
        kSecAttrKeyType: constant("kSecAttrKeyTypeECSECPrimeRandom"),
        kSecAttrAccessGroup: access,
        ...extra,
      };
      const keys = Object.keys(fields).map(constant);
      return own(
        dictionary(
          null,
          keys,
          Object.values(fields),
          keys.length,
          cf.symbol("kCFTypeDictionaryKeyCallBacks"),
          cf.symbol("kCFTypeDictionaryValueCallBacks"),
        ),
      );
    };
    return await run({
      async list() {
        const out: [bigint | null] = [null];
        const request = query({
          kSecReturnAttributes: yes,
          kSecMatchLimit: constant("kSecMatchLimitAll"),
        });
        const status = await new Promise<number>((resolve, reject) => {
          copy.async(request, out, (cause: unknown, status: number) => {
            if (cause || (status !== 0 && status !== errSecItemNotFound)) {
              reject(new KeychainError({ operation: "SecItemCopyMatching", status, cause }));
            } else resolve(status);
          });
        });
        if (status === errSecItemNotFound) return [];
        const rows = own(out[0]);
        const items = [];
        for (let i = 0; i < count(rows); i++) {
          const row = at(rows, i);
          const actual = get(row, constant("kSecAttrAccessGroup"));
          if (!actual || !equal(actual, access)) continue;
          // Chromium stores modern IDs in the application label, with sealed metadata in the tag.
          const label = get(row, constant("kSecAttrApplicationLabel"));
          const tag = get(row, constant("kSecAttrApplicationTag"));
          if (
            !label ||
            type(label) !== dataType ||
            length(label) !== 32 ||
            !tag ||
            type(tag) !== dataType ||
            !length(tag)
          )
            continue;
          // Electron forbids external ArrayBuffers, so copy into a V8-owned buffer.
          const id = Buffer.alloc(32);
          copyBytes(label, { location: 0, length: id.length }, id);
          const created = get(row, constant("kSecAttrCreationDate"));
          items.push({
            id,
            created:
              created && type(created) === dateType
                ? Math.round((date(created) + 978307200) * 1000)
                : null,
          });
        }
        return items;
      },
      async remove(id) {
        const request = query({ kSecAttrApplicationLabel: own(data(null, id, id.length)) });
        await new Promise<void>((resolve, reject) => {
          remove.async(request, (cause: unknown, status: number) => {
            if (cause || status !== 0) {
              reject(new KeychainError({ operation: "SecItemDelete", status, cause }));
            } else resolve();
          });
        });
      },
    });
  } finally {
    for (const value of owned.reverse()) release(value);
  }
}

export const listTouchIdPasskeys = (group: string) =>
  withKeychain(group, async ({ list }) =>
    (await list()).map(({ id, created }) => ({ fingerprint: fingerprint(id), created })),
  );

export const deleteTouchIdPasskey = (group: string, selected: string) =>
  withKeychain(group, async ({ list, remove }) => {
    const matches = (await list()).filter(({ id }) => fingerprint(id) === selected);
    const [match] = matches;
    if (!match || matches.length !== 1) throw new Error("Passkey changed");
    await remove(match.id);
  });
