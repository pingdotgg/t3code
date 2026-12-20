import * as NodeModule from "node:module";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

const TOKEN_QUERY = 0x8;
const TOKEN_USER_CLASS = 1;
const ACL_REVISION = 2;
const OBJECT_AND_CONTAINER_INHERIT = 0x3;
const FILE_ALL_ACCESS = 0x1f01ff;
const SE_FILE_OBJECT = 1;
const DACL_SECURITY_INFORMATION = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
// Room for TOKEN_USER or an ACL with one ACE at the largest SID size (68 bytes).
const BUFFER_BYTES = 256;

/**
 * Windows ignores chmod modes, so the directory's ACL is replaced instead: full control for the
 * current user's SID alone, without inherited grants. Every file and folder beneath it is reset
 * to inherit only that grant, so files written there later are owner-only from creation.
 */
export function restrictToCurrentUser(directory: string): void {
  const koffi = requireForKoffi("koffi") as typeof import("koffi");
  const kernel32 = koffi.load("kernel32.dll");
  const advapi32 = koffi.load("advapi32.dll");
  const getLastError = kernel32.func("__stdcall", "GetLastError", "uint32", []);
  const check = (ok: number, name: string) => {
    if (!ok) throw new Error(`${name} failed with Win32 error ${getLastError()}`);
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
  const addAccessAllowedAceEx = advapi32.func("__stdcall", "AddAccessAllowedAceEx", "int", [
    "void *",
    "uint32",
    "uint32",
    "uint32",
    "void *",
  ]);
  const treeResetNamedSecurityInfo = advapi32.func(
    "__stdcall",
    "TreeResetNamedSecurityInfoW",
    "uint32",
    [
      "str16",
      "int",
      "uint32",
      "void *",
      "void *",
      "void *",
      "void *",
      "int",
      "void *",
      "int",
      "void *",
    ],
  );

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
  const userSid = koffi.decode(tokenUser, "void *");

  const acl = Buffer.alloc(BUFFER_BYTES);
  check(initializeAcl(acl, acl.length, ACL_REVISION), "InitializeAcl");
  check(
    addAccessAllowedAceEx(
      acl,
      ACL_REVISION,
      OBJECT_AND_CONTAINER_INHERIT,
      FILE_ALL_ACCESS,
      userSid,
    ),
    "AddAccessAllowedAceEx",
  );
  // KeepExplicit = FALSE also strips grants added directly to files inside, not just inherited ones.
  const status = treeResetNamedSecurityInfo(
    directory,
    SE_FILE_OBJECT,
    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
    null,
    null,
    acl,
    null,
    0,
    null,
    0,
    null,
  );
  if (status !== 0)
    throw new Error(`TreeResetNamedSecurityInfoW failed with Win32 error ${status}`);
}
