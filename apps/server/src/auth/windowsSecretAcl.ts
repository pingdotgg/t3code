// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem cannot tell a junction from a directory.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as Context from "effect/Context";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

type KoffiModule = Pick<typeof import("koffi"), "load" | "sizeof">;

export interface WindowsSecretAclService {
  /**
   * Replaces the directory's access list with one that grants only the current user and SYSTEM,
   * and makes everything already inside inherit it. Returns `false` when the volume keeps no
   * access lists. Throws when a native call fails.
   */
  readonly restrictToCurrentUser: (directory: string) => boolean;
}

const SE_FILE_OBJECT = 1;
const DACL_SECURITY_INFORMATION = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
const FILE_PERSISTENT_ACLS = 0x8;
const TOKEN_QUERY = 0x8;
const TOKEN_USER_CLASS = 1;
const SDDL_REVISION_1 = 1;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const MAX_VOLUME_PATH_CHARS = 1024;

const failed = (call: string, code?: number) =>
  new Error(`${call} failed${code === undefined ? "" : ` with Windows error ${code}`}.`);

// A SID is a revision byte, a sub-authority count, a 6-byte big-endian authority, then that many
// little-endian 32-bit sub-authorities.
const formatSid = (sid: Buffer): string => {
  const subAuthorities = Array.from({ length: sid.readUInt8(1) }, (_, index) =>
    sid.readUInt32LE(8 + index * 4),
  );
  return ["S", sid.readUInt8(0), sid.readUIntBE(2, 6), ...subAuthorities].join("-");
};

function makeWindowsSecretAcl(loadKoffi: () => KoffiModule): WindowsSecretAclService {
  const bind = () => {
    const koffi = loadKoffi();
    const pointerBytes = koffi.sizeof("void *");
    const kernel32 = koffi.load("kernel32.dll");
    const advapi32 = koffi.load("advapi32.dll");
    return {
      pointerBytes,
      getCurrentProcess: kernel32.func("void *GetCurrentProcess()"),
      closeHandle: kernel32.func("bool CloseHandle(void *handle)"),
      localFree: kernel32.func("void *LocalFree(void *memory)"),
      getVolumePathName: kernel32.func(
        "bool GetVolumePathNameW(str16 fileName, void *volumePath, uint32 length)",
      ),
      getVolumeInformation: kernel32.func(
        "bool GetVolumeInformationW(str16 root, void *name, uint32 nameSize, void *serial, void *componentLength, _Out_ uint32 *flags, void *fileSystem, uint32 fileSystemSize)",
      ),
      openProcessToken: advapi32.func(
        "bool OpenProcessToken(void *process, uint32 access, _Out_ void **token)",
      ),
      getTokenInformation: advapi32.func(
        "bool GetTokenInformation(void *token, int informationClass, void *information, uint32 length, _Out_ uint32 *returnLength)",
      ),
      convertSecurityDescriptor: advapi32.func(
        "bool ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 sddl, uint32 revision, _Out_ void **descriptor, void *size)",
      ),
      getSecurityDescriptorDacl: advapi32.func(
        "bool GetSecurityDescriptorDacl(void *descriptor, _Out_ int *present, _Out_ void **dacl, _Out_ int *defaulted)",
      ),
      setNamedSecurityInfo: advapi32.func(
        "uint32 SetNamedSecurityInfoW(str16 name, int objectType, uint32 securityInfo, void *owner, void *group, void *dacl, void *sacl)",
      ),
    };
  };
  let bound: ReturnType<typeof bind> | undefined;
  const native = () => (bound ??= bind());

  const volumeKeepsAcls = (directory: string): boolean => {
    const volumePath = Buffer.alloc(MAX_VOLUME_PATH_CHARS * 2);
    if (!native().getVolumePathName(directory, volumePath, MAX_VOLUME_PATH_CHARS)) {
      throw failed("GetVolumePathNameW");
    }
    const text = volumePath.toString("utf16le");
    const root = text.slice(0, text.indexOf("\0"));
    const flags: [number] = [0];
    if (!native().getVolumeInformation(root, null, 0, null, null, flags, null, 0)) {
      throw failed("GetVolumeInformationW");
    }
    return (flags[0] & FILE_PERSISTENT_ACLS) !== 0;
  };

  const currentUserSid = (): string => {
    const token: [unknown] = [null];
    if (!native().openProcessToken(native().getCurrentProcess(), TOKEN_QUERY, token)) {
      throw failed("OpenProcessToken");
    }
    try {
      // TOKEN_USER is a pointer and a pointer-aligned attribute field; the SID it points at
      // follows them in the same buffer.
      const information = Buffer.alloc(256);
      const length: [number] = [0];
      if (
        !native().getTokenInformation(
          token[0],
          TOKEN_USER_CLASS,
          information,
          information.length,
          length,
        )
      ) {
        throw failed("GetTokenInformation");
      }
      return formatSid(information.subarray(native().pointerBytes * 2, length[0]));
    } finally {
      native().closeHandle(token[0]);
    }
  };

  const setDacl = (target: string, sddl: string, inheritance: number): number => {
    const descriptor: [unknown] = [null];
    if (!native().convertSecurityDescriptor(sddl, SDDL_REVISION_1, descriptor, null)) {
      throw failed("ConvertStringSecurityDescriptorToSecurityDescriptorW");
    }
    try {
      const present: [number] = [0];
      const dacl: [unknown] = [null];
      const defaulted: [number] = [0];
      if (
        !native().getSecurityDescriptorDacl(descriptor[0], present, dacl, defaulted) ||
        present[0] === 0 ||
        dacl[0] === null
      ) {
        throw failed("GetSecurityDescriptorDacl");
      }
      return native().setNamedSecurityInfo(
        target,
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | inheritance,
        null,
        null,
        dacl[0],
        null,
      ) as number;
    } finally {
      native().localFree(descriptor[0]);
    }
  };

  // An entry's own grants and a blocked inheritance both outlive a change to the parent, so each
  // one is reset to an empty list that inherits. A junction or symlink is left alone: resetting
  // it would rewrite whatever it points at.
  const inheritBelow = (directory: string): void => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const target = NodePath.join(directory, entry.name);
      const status = setDacl(target, "D:", UNPROTECTED_DACL_SECURITY_INFORMATION);
      // Another process may remove a temporary file between the listing and the call.
      if (status === ERROR_FILE_NOT_FOUND || status === ERROR_PATH_NOT_FOUND) continue;
      if (status !== 0) throw failed("SetNamedSecurityInfoW", status);
      if (entry.isDirectory()) inheritBelow(target);
    }
  };

  return {
    restrictToCurrentUser: (directory) => {
      if (!volumeKeepsAcls(directory)) return false;
      const status = setDacl(
        directory,
        `D:(A;OICI;FA;;;${currentUserSid()})(A;OICI;FA;;;SY)`,
        PROTECTED_DACL_SECURITY_INFORMATION,
      );
      if (status !== 0) throw failed("SetNamedSecurityInfoW", status);
      inheritBelow(directory);
      return true;
    },
  };
}

const defaultWindowsSecretAcl = makeWindowsSecretAcl(() => requireForKoffi("koffi") as KoffiModule);

/** Native access-list calls for the secrets directory, through `koffi`. */
export const WindowsSecretAcl = Context.Reference<WindowsSecretAclService>(
  "t3/auth/windowsSecretAcl/WindowsSecretAcl",
  {
    defaultValue: () => defaultWindowsSecretAcl,
  },
);
