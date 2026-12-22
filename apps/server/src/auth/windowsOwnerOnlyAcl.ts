import * as NodeModule from "node:module";

import * as Context from "effect/Context";
import * as Schema from "effect/Schema";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const TOKEN_QUERY = 0x8;
const TOKEN_USER_CLASS = 1;
const ACL_REVISION = 2;
const FILE_ALL_ACCESS = 0x1f01ff;
const SE_FILE_OBJECT = 1;
const DACL_SECURITY_INFORMATION = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
// Room for TOKEN_USER or an ACL with one ACE at the largest SID size (68 bytes).
const BUFFER_BYTES = 256;

/** Names the Win32 call that failed and its error code; loader text stays in `cause`. */
export class WindowsAclError extends Schema.TaggedError<WindowsAclError>()("WindowsAclError", {
  call: Schema.String,
  win32Error: Schema.optional(Schema.Number),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.call} failed${this.win32Error === undefined ? "" : ` with Win32 error ${this.win32Error}`}.`;
  }
}

let ownerOnlyAcl: { readonly apply: (path: string) => number } | undefined;

const loadNativeLibraries = () => {
  try {
    const koffi = requireForKoffi("koffi") as typeof import("koffi");
    // Both DLLs exist on every Windows; they fail to load only on a host that is not Windows.
    return { koffi, kernel32: koffi.load("kernel32.dll"), advapi32: koffi.load("advapi32.dll") };
  } catch (cause) {
    throw new WindowsAclError({ call: "load koffi", cause });
  }
};

const loadOwnerOnlyAcl = () => {
  if (ownerOnlyAcl !== undefined) return ownerOnlyAcl;
  const { koffi, kernel32, advapi32 } = loadNativeLibraries();
  const getLastError = kernel32.func("__stdcall", "GetLastError", "uint32", []);
  const check = (ok: number, call: string) => {
    if (!ok) throw new WindowsAclError({ call, win32Error: getLastError() });
  };
  const getCurrentProcess = kernel32.func("__stdcall", "GetCurrentProcess", "void *", []);
  const closeHandle = kernel32.func("__stdcall", "CloseHandle", "int", ["void *"]);
  const openProcessToken = advapi32.func("__stdcall", "OpenProcessToken", "int", [
    "void *",
    "uint32",
    koffi.out(koffi.pointer("void *")),
  ]);
  const getTokenInformation = advapi32.func("__stdcall", "GetTokenInformation", "int", [
    "void *",
    "int",
    "void *",
    "uint32",
    koffi.out(koffi.pointer("uint32")),
  ]);
  const initializeAcl = advapi32.func("__stdcall", "InitializeAcl", "int", [
    "void *",
    "uint32",
    "uint32",
  ]);
  const addAccessAllowedAce = advapi32.func("__stdcall", "AddAccessAllowedAce", "int", [
    "void *",
    "uint32",
    "uint32",
    "void *",
  ]);
  const setNamedSecurityInfo = advapi32.func("__stdcall", "SetNamedSecurityInfoW", "uint32", [
    "str16",
    "int",
    "uint32",
    "void *",
    "void *",
    "void *",
    "void *",
  ]);

  const token: [unknown] = [null];
  check(openProcessToken(getCurrentProcess(), TOKEN_QUERY, token), "OpenProcessToken");
  // TOKEN_USER starts with a pointer to the user's SID, stored later in the same buffer.
  const tokenUser = Buffer.alloc(BUFFER_BYTES);
  try {
    check(
      getTokenInformation(token[0], TOKEN_USER_CLASS, tokenUser, tokenUser.length, [0]),
      "GetTokenInformation",
    );
  } finally {
    closeHandle(token[0]);
  }
  const acl = Buffer.alloc(BUFFER_BYTES);
  check(initializeAcl(acl, acl.length, ACL_REVISION), "InitializeAcl");
  check(
    addAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, koffi.decode(tokenUser, "void *")),
    "AddAccessAllowedAce",
  );
  ownerOnlyAcl = {
    apply: (path) =>
      setNamedSecurityInfo(
        path,
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        null,
        null,
        acl,
        null,
      ),
  };
  return ownerOnlyAcl;
};

/**
 * Windows ignores chmod modes, so the file's DACL is replaced instead: full control for the
 * current user's SID alone, with inherited grants blocked. The file's creator owns it, so this
 * works even where the user cannot change the directory's own DACL.
 */
function restrictFileToCurrentUser(path: string): void {
  const status = loadOwnerOnlyAcl().apply(path);
  if (status !== 0)
    throw new WindowsAclError({ call: "SetNamedSecurityInfoW", win32Error: status });
}

/** The ACL call the secret store makes; tests swap it to reach failures an administrator never hits. */
export const RestrictFileToCurrentUser = Context.Reference<(path: string) => void>(
  "t3/auth/RestrictFileToCurrentUser",
  { defaultValue: () => restrictFileToCurrentUser },
);
