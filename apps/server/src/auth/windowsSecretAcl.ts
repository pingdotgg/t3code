// oxlint-disable effecttsgo/node-builtin-import -- Effect's FileSystem cannot tell a junction from a directory.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as Context from "effect/Context";

// A single-executable server resolves packages on disk only through `require`.
const requireForKoffi = NodeModule.createRequire(import.meta.url);

type KoffiModule = Pick<typeof import("koffi"), "load" | "sizeof" | "decode">;

interface WindowsSecretDeliveries {
  /** Where delivered secret files are written. */
  readonly directory: string;
  /** The directory whose readers a delivery is handed to. */
  readonly readersOf: string;
}

export interface WindowsSecretAclService {
  /**
   * Makes the current user the owner of `directory` and everything inside, grants only that user
   * and SYSTEM, and makes the contents inherit it; a file in `deliveries.directory` gets what
   * `allowReadersOf` gives it. `false`: the volume keeps no access lists. Throws on failure.
   */
  readonly restrictToCurrentUser: (
    directory: string,
    deliveries: WindowsSecretDeliveries,
  ) => boolean;
  /**
   * Lets the machine or domain accounts whose grants on `directory` reach the files in it read
   * `file`, next to the current user and SYSTEM. Does nothing on a volume that keeps no access lists. Throws when a
   * native call fails.
   */
  readonly allowReadersOf: (file: string, directory: string) => void;
}

const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
const FILE_PERSISTENT_ACLS = 0x8;
const TOKEN_QUERY = 0x8;
const TOKEN_USER_CLASS = 1;
const SDDL_REVISION_1 = 1;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_PATH_NOT_FOUND = 3;
const MAX_VOLUME_PATH_CHARS = 1024;

const SDDL_ACE = /\(([^;()]*);([^;()]*);([^;()]*);;;([^;()]*)\)/g;
const SDDL_READ_RIGHTS = ["FA", "FR", "GA", "GR", "CC"];
const FILE_READ_DATA = 0x1;
const grantsRead = (rights: string): boolean =>
  rights.startsWith("0x")
    ? (Number.parseInt(rights, 16) & FILE_READ_DATA) !== 0
    : Array.from(rights.matchAll(/../g)).some(([right]) => SDDL_READ_RIGHTS.includes(right));

// An account or group created on this machine or its domain, which is what a sandbox setup
// grants. Built-in groups such as Users or Everyone are far wider than one provider's commands.
const LOCAL_OR_DOMAIN_SID = /^S-1-5-21-/;

/**
 * The entries a file would inherit from a directory with this access list, cut down to reading
 * and to accounts and groups of this machine or domain: a denial is kept as it is, an allowance
 * that includes reading becomes read-only. A list holding any other kind of entry (a conditional
 * or object one) yields nothing, since dropping a denial would widen what is left.
 */
export const readOnlyFileEntries = (directorySddl: string): string => {
  const types = Array.from(directorySddl.matchAll(/\(([A-Z]+);/g), ([, type]) => type);
  if (types.some((type) => type !== "A" && type !== "D")) return "";
  return Array.from(directorySddl.matchAll(SDDL_ACE))
    .flatMap(([, type, flags, rights, trustee]) => {
      if (flags === undefined || rights === undefined || trustee === undefined) return [];
      if (!flags.includes("OI")) return [];
      if (type === "D") return [{ denial: true, entry: `(D;;${rights};;;${trustee})` }];
      if (!LOCAL_OR_DOMAIN_SID.test(trustee) || !grantsRead(rights)) return [];
      return [{ denial: false, entry: `(A;;FR;;;${trustee})` }];
    })
    .toSorted((left, right) => Number(right.denial) - Number(left.denial))
    .map(({ entry }) => entry)
    .join("");
};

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
      getNamedSecurityInfo: advapi32.func(
        "uint32 GetNamedSecurityInfoW(str16 name, int objectType, uint32 securityInfo, void *owner, void *group, void *dacl, void *sacl, _Out_ void **descriptor)",
      ),
      convertSecurityDescriptorToString: advapi32.func(
        "bool ConvertSecurityDescriptorToStringSecurityDescriptorW(void *descriptor, uint32 revision, uint32 securityInfo, _Out_ void **sddl, void *length)",
      ),
      decodeString: (pointer: unknown) => koffi.decode(pointer, "char16_t", -1) as string,
      getSecurityDescriptorOwner: advapi32.func(
        "bool GetSecurityDescriptorOwner(void *descriptor, _Out_ void **owner, _Out_ int *defaulted)",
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

  let userSid: string | undefined;
  const currentUserSid = (): string => (userSid ??= readCurrentUserSid());
  const readCurrentUserSid = (): string => {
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

  // The owner of an object may rewrite its access list whatever the list says, so an object
  // another account created is taken over along with the list.
  const setDacl = (target: string, dacl: string, inheritance: number): number => {
    const descriptor: [unknown] = [null];
    const sddl = `O:${currentUserSid()}${dacl}`;
    if (!native().convertSecurityDescriptor(sddl, SDDL_REVISION_1, descriptor, null)) {
      throw failed("ConvertStringSecurityDescriptorToSecurityDescriptorW");
    }
    try {
      const present: [number] = [0];
      const list: [unknown] = [null];
      const owner: [unknown] = [null];
      const defaulted: [number] = [0];
      if (
        !native().getSecurityDescriptorDacl(descriptor[0], present, list, defaulted) ||
        present[0] === 0 ||
        list[0] === null
      ) {
        throw failed("GetSecurityDescriptorDacl");
      }
      if (
        !native().getSecurityDescriptorOwner(descriptor[0], owner, defaulted) ||
        owner[0] === null
      ) {
        throw failed("GetSecurityDescriptorOwner");
      }
      const apply = (securityInfo: number) =>
        native().setNamedSecurityInfo(
          target,
          SE_FILE_OBJECT,
          securityInfo | DACL_SECURITY_INFORMATION | inheritance,
          owner[0],
          null,
          list[0],
          null,
        ) as number;
      const status = apply(OWNER_SECURITY_INFORMATION);
      if (status !== ERROR_ACCESS_DENIED) return status;
      // Setting the owner needs a right that an owner holding less than full control lacks. The
      // list alone can still be replaced, and it grants that right for the second call.
      const listOnly = apply(0);
      return listOnly === 0 ? apply(OWNER_SECURITY_INFORMATION) : listOnly;
    } finally {
      native().localFree(descriptor[0]);
    }
  };

  const readDacl = (target: string): string => {
    const descriptor: [unknown] = [null];
    const status = native().getNamedSecurityInfo(
      target,
      SE_FILE_OBJECT,
      DACL_SECURITY_INFORMATION,
      null,
      null,
      null,
      null,
      descriptor,
    ) as number;
    if (status !== 0) throw failed("GetNamedSecurityInfoW", status);
    try {
      const sddl: [unknown] = [null];
      if (
        !native().convertSecurityDescriptorToString(
          descriptor[0],
          SDDL_REVISION_1,
          DACL_SECURITY_INFORMATION,
          sddl,
          null,
        )
      ) {
        throw failed("ConvertSecurityDescriptorToStringSecurityDescriptorW");
      }
      try {
        return native().decodeString(sddl[0]);
      } finally {
        native().localFree(sddl[0]);
      }
    } finally {
      native().localFree(descriptor[0]);
    }
  };

  // The server's own grants come first, so a denial carried over from the directory cannot
  // lock the server out of a file it has to sweep.
  const handOffDacl = (directory: string) =>
    `D:(A;;FA;;;${currentUserSid()})(A;;FA;;;SY)${readOnlyFileEntries(readDacl(directory))}`;

  // An entry's own grants and a blocked inheritance both outlive a change to the parent, so each
  // one is reset to an empty list that inherits. A delivery keeps its hand-off instead, or the
  // command holding its path would lose the file at every start. A junction or symlink is left
  // alone: resetting it would rewrite whatever it points at.
  const inheritBelow = (directory: string, deliveries: WindowsSecretDeliveries): void => {
    const delivered = NodePath.relative(directory, deliveries.directory) === "";
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const target = NodePath.join(directory, entry.name);
      const status =
        delivered && entry.isFile()
          ? setDacl(target, handOffDacl(deliveries.readersOf), PROTECTED_DACL_SECURITY_INFORMATION)
          : setDacl(target, "D:", UNPROTECTED_DACL_SECURITY_INFORMATION);
      // Another process may remove a temporary file between the listing and the call.
      if (status === ERROR_FILE_NOT_FOUND || status === ERROR_PATH_NOT_FOUND) continue;
      if (status !== 0) throw failed("SetNamedSecurityInfoW", status);
      if (entry.isDirectory()) inheritBelow(target, deliveries);
    }
  };

  return {
    restrictToCurrentUser: (directory, deliveries) => {
      if (!volumeKeepsAcls(directory)) return false;
      const status = setDacl(
        directory,
        `D:(A;OICI;FA;;;${currentUserSid()})(A;OICI;FA;;;SY)`,
        PROTECTED_DACL_SECURITY_INFORMATION,
      );
      if (status !== 0) throw failed("SetNamedSecurityInfoW", status);
      inheritBelow(directory, deliveries);
      return true;
    },
    allowReadersOf: (file, directory) => {
      if (!volumeKeepsAcls(file)) return;
      const status = setDacl(file, handOffDacl(directory), PROTECTED_DACL_SECURITY_INFORMATION);
      if (status !== 0) throw failed("SetNamedSecurityInfoW", status);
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
