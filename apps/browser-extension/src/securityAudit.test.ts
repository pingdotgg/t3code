import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const sourceRoot = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));

const sourceFiles = async (directory: string): Promise<string[]> => {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const absolute = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(absolute)));
    else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(absolute);
    }
  }
  return files;
};

// The cookies permission exists only so tabs.create can target a container. Reading cookies
// would hand the agent the user's session, so the source must never call these.
const FORBIDDEN_CALLS = [
  { name: "cookies.getAll", pattern: /cookies\s*\.\s*getAll\s*\(/ },
  { name: "cookies.get", pattern: /cookies\s*\.\s*get\s*\(/ },
  { name: "cookies.getAllCookieStores", pattern: /cookies\s*\.\s*getAllCookieStores\s*\(/ },
] as const;

// Zen/Firefox adds `upgrade-insecure-requests` to the implicit MV3 extension_pages CSP, which
// rewrites the plaintext ws://127.0.0.1 bridge URL to wss:// and breaks the local connection.
// Declaring the policy explicitly keeps the strict script rules without that upgrade directive.
describe("extension manifest CSP audit", () => {
  it("declares a strict extension_pages CSP without upgrade-insecure-requests", async () => {
    const manifestPath = NodePath.join(sourceRoot, "..", "manifest.firefox.json");
    const manifest = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8")) as {
      content_security_policy?: { extension_pages?: unknown };
    };

    const policy = manifest.content_security_policy?.extension_pages;
    expect(typeof policy).toBe("string");
    const extensionPages = policy as string;

    expect(extensionPages).toContain("script-src 'self'");
    expect(extensionPages).toContain("object-src 'self'");
    expect(extensionPages).not.toContain("upgrade-insecure-requests");
    expect(extensionPages).not.toContain("unsafe-eval");
    expect(extensionPages).not.toContain("unsafe-inline");
  });
});

describe("extension source security audit", () => {
  it("never reads cookies from the extension source", async () => {
    const files = await sourceFiles(sourceRoot);
    expect(files.length).toBeGreaterThan(0);
    const violations: string[] = [];
    for (const file of files) {
      const contents = await NodeFSP.readFile(file, "utf8");
      for (const forbidden of FORBIDDEN_CALLS) {
        if (forbidden.pattern.test(contents)) {
          violations.push(`${forbidden.name} in ${NodePath.relative(sourceRoot, file)}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
