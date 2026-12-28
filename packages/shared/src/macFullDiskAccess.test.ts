import { describe, expect, it } from "vite-plus/test";
import { hasMacFullDiskAccess, isMacTccProtectedPath } from "./macFullDiskAccess.ts";

describe("macFullDiskAccess", () => {
  it("reports true immediately on non-darwin platforms", async () => {
    expect(await hasMacFullDiskAccess("/home/tester", "linux")).toBe(true);
    expect(await hasMacFullDiskAccess("C:\\Users\\tester", "win32")).toBe(true);
  });

  it("identifies macOS TCC-protected user folders, MobileSync, and /Volumes mounts", () => {
    const home = "/Users/alex";
    expect(isMacTccProtectedPath("/Users/alex/Desktop", home)).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/dEsKtOp/project", home)).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/Documents/project", home)).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/Music/Library", home)).toBe(true);
    expect(
      isMacTccProtectedPath(
        "/Users/alex/Library/Mobile Documents/com~apple~CloudDocs/project",
        home,
      ),
    ).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/Library/CloudStorage/Drive", home)).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/Downloads/archive.zip", home)).toBe(true);
    expect(
      isMacTccProtectedPath("/Users/alex/Library/Application Support/MobileSync/Backup", home),
    ).toBe(true);
    expect(isMacTccProtectedPath("/Users/alex/Library/Containers/com.apple.Safari", home)).toBe(
      true,
    );
    expect(
      isMacTccProtectedPath("/Users/alex/Library/Group Containers/group.com.apple.notes", home),
    ).toBe(true);
    expect(isMacTccProtectedPath("/Volumes/ExternalSSD", home)).toBe(true);
    expect(isMacTccProtectedPath("/Volumes/ExternalSSD/Code", home)).toBe(true);

    // Non-TCC paths stay allowed without Full Disk Access.
    expect(isMacTccProtectedPath("/", home)).toBe(false);
    expect(isMacTccProtectedPath("/Volumes", home)).toBe(false);
    expect(isMacTccProtectedPath("/Users/alex", home)).toBe(false);
    expect(isMacTccProtectedPath("/Users/alex/code/app", home)).toBe(false);
    expect(isMacTccProtectedPath("/Users/alex/DocumentsBackup", home)).toBe(false);
    expect(isMacTccProtectedPath("/Users/alex/Library/Developer/Xcode/DerivedData", home)).toBe(
      false,
    );
  });
});
