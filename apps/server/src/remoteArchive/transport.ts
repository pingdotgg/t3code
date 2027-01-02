// oxlint-disable effecttsgo/node-builtin-import -- protocol clients and filesystem streams are Node APIs.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { RemoteArchiveProtocol } from "@t3tools/contracts/remoteArchive";
import { Client as FtpClient } from "basic-ftp";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Client as SshClient } from "ssh2";
import * as Undici from "undici";

export class RemoteArchiveTransportError extends Schema.TaggedError<RemoteArchiveTransportError>()(
  "RemoteArchiveTransportError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

export interface RemoteArchiveDestination {
  readonly protocol: RemoteArchiveProtocol;
  readonly url: string;
  readonly directory: string;
  readonly username: string;
  readonly password: string;
  readonly hostKeyFingerprint: string;
}

export interface RemoteArchiveTransport {
  readonly upload: (
    localFile: string,
    remotePath: string,
  ) => Effect.Effect<void, RemoteArchiveTransportError>;
  readonly download: (
    remotePath: string,
    localFile: string,
  ) => Effect.Effect<void, RemoteArchiveTransportError>;
  readonly remove: (remotePath: string) => Effect.Effect<void, RemoteArchiveTransportError>;
  readonly describe: (remotePath: string) => string;
}

const fail = (reason: string, cause?: unknown) =>
  new RemoteArchiveTransportError({
    reason,
    ...(cause === undefined ? {} : { cause }),
  });

const trimSlashes = (value: string) => value.replace(/^\/+|\/+$/g, "");

const SFTP_OPERATION_TIMEOUT = Duration.minutes(15);

function matchesHostKeyFingerprint(configured: string, key: Buffer): boolean {
  const normalized = configured
    .trim()
    .replace(/^sha256:/i, "")
    .replaceAll(/\s+/g, "");
  if (normalized.length === 0) return false;
  const hex = normalized.replaceAll(":", "");
  const expected = /^[0-9a-f]{64}$/i.test(hex)
    ? Buffer.from(hex, "hex").toString("base64")
    : normalized;
  const actual = NodeCrypto.createHash("sha256").update(key).digest("base64");
  return expected === actual || expected.replace(/=+$/, "") === actual.replace(/=+$/, "");
}

const splitRemotePath = (remotePath: string) =>
  trimSlashes(remotePath)
    .split("/")
    .filter((segment) => segment.length > 0);

const remotePathOf = (directory: string, fileName: string) =>
  [...splitRemotePath(directory), fileName].join("/");

const posixDirname = (value: string) => {
  const index = value.lastIndexOf("/");
  return index <= 0 ? "" : value.slice(0, index);
};

function webDavTransport(destination: RemoteArchiveDestination): RemoteArchiveTransport {
  const base = (() => {
    try {
      return new URL(destination.url);
    } catch (cause) {
      throw fail("The WebDAV URL is not valid.", cause);
    }
  })();
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw fail("WebDAV needs an http:// or https:// URL.");
  }
  const authorization =
    destination.username.length > 0
      ? `Basic ${Buffer.from(`${destination.username}:${destination.password}`, "utf8").toString("base64")}`
      : undefined;
  const headers = authorization === undefined ? {} : { Authorization: authorization };
  const collectionUrl = (segments: ReadonlyArray<string>) => {
    const url = new URL(base.href);
    const basePath = url.pathname.replace(/\/+$/, "");
    url.pathname = `${basePath}/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
    return url;
  };
  const fileUrl = (remotePath: string) => collectionUrl(splitRemotePath(remotePath));
  const ensureCollections = (remotePath: string) =>
    Effect.tryPromise({
      try: async () => {
        const directories = posixDirname(trimSlashes(remotePath)).split("/").filter(Boolean);
        for (let index = 1; index <= directories.length; index += 1) {
          const response = await Undici.fetch(collectionUrl(directories.slice(0, index)), {
            method: "MKCOL",
            headers,
          });
          if (response.ok || [301, 405, 409].includes(response.status)) continue;
          throw new Error(`MKCOL ${index} answered ${response.status}.`);
        }
      },
      catch: (cause) => fail("Could not prepare the WebDAV directory.", cause),
    });
  return {
    upload: (localFile, remotePath) =>
      ensureCollections(remotePath).pipe(
        Effect.andThen(
          Effect.tryPromise({
            try: async () => {
              const body = await NodeFSP.readFile(localFile);
              const response = await Undici.fetch(fileUrl(remotePath), {
                method: "PUT",
                headers: { ...headers, "Content-Type": "application/octet-stream" },
                body: new Uint8Array(body),
              });
              if (!response.ok) throw new Error(`PUT answered ${response.status}.`);
            },
            catch: (cause) => fail("Could not upload to WebDAV.", cause),
          }),
        ),
      ),
    download: (remotePath, localFile) =>
      Effect.tryPromise({
        try: async () => {
          const response = await Undici.fetch(fileUrl(remotePath), { headers });
          if (!response.ok) throw new Error(`GET answered ${response.status}.`);
          const bytes = new Uint8Array(await response.arrayBuffer());
          await NodeFSP.mkdir(NodePath.dirname(localFile), { recursive: true });
          await NodeFSP.writeFile(localFile, bytes);
        },
        catch: (cause) => fail("Could not download from WebDAV.", cause),
      }),
    remove: (remotePath) =>
      Effect.tryPromise({
        try: async () => {
          const response = await Undici.fetch(fileUrl(remotePath), { method: "DELETE", headers });
          if (!response.ok && response.status !== 404) {
            throw new Error(`DELETE answered ${response.status}.`);
          }
        },
        catch: (cause) => fail("Could not remove from WebDAV.", cause),
      }),
    describe: (remotePath) =>
      `${base.origin}${collectionUrl(splitRemotePath(remotePath)).pathname}`,
  };
}

function localTransport(destination: RemoteArchiveDestination): RemoteArchiveTransport {
  const base = destination.url.trim();
  if (base.length === 0) throw fail("The SMB mount path is empty.");
  const absoluteBase = NodePath.resolve(base);
  const localPath = (remotePath: string) =>
    NodePath.join(absoluteBase, ...splitRemotePath(remotePath));
  return {
    upload: (localFile, remotePath) =>
      Effect.tryPromise({
        try: async () => {
          const destinationPath = localPath(remotePath);
          await NodeFSP.mkdir(NodePath.dirname(destinationPath), { recursive: true });
          await NodeFSP.copyFile(localFile, destinationPath);
        },
        catch: (cause) => fail("Could not write to the SMB mount.", cause),
      }),
    download: (remotePath, localFile) =>
      Effect.tryPromise({
        try: async () => {
          await NodeFSP.mkdir(NodePath.dirname(localFile), { recursive: true });
          await NodeFSP.copyFile(localPath(remotePath), localFile);
        },
        catch: (cause) => fail("Could not read from the SMB mount.", cause),
      }),
    remove: (remotePath) =>
      Effect.tryPromise({
        try: async () => {
          await NodeFSP.rm(localPath(remotePath), { force: true });
        },
        catch: (cause) => fail("Could not remove from the SMB mount.", cause),
      }),
    describe: (remotePath) => localPath(remotePath),
  };
}

function sftpTransport(destination: RemoteArchiveDestination): RemoteArchiveTransport {
  const parsed = (() => {
    try {
      return new URL(
        destination.url.includes("://") ? destination.url : `sftp://${destination.url}`,
      );
    } catch (cause) {
      throw fail("The SFTP address is not valid.", cause);
    }
  })();
  const host = parsed.hostname;
  if (host.length === 0) throw fail("The SFTP host is empty.");
  const port = parsed.port.length > 0 ? Number(parsed.port) : 22;
  const username =
    destination.username.length > 0 ? destination.username : decodeURIComponent(parsed.username);
  if (username.length === 0) throw fail("The SFTP username is empty.");
  const hostKeyFingerprint = destination.hostKeyFingerprint.trim();
  if (hostKeyFingerprint.length === 0) {
    throw fail("The SFTP host key fingerprint is not configured.");
  }
  const basePath = trimSlashes(decodeURIComponent(parsed.pathname));
  const remotePath = (path: string) => NodePath.posix.join("/", basePath, ...splitRemotePath(path));
  const withSftp = <A>(
    operation: (sftp: import("ssh2").SFTPWrapper) => Promise<A>,
    message: string,
  ) =>
    Effect.tryPromise({
      try: (signal) =>
        new Promise<A>((resolve, reject) => {
          const client = new SshClient();
          let settled = false;
          const cleanup = () => signal.removeEventListener("abort", abort);
          const failOnce = (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            client.end();
            reject(error);
          };
          const abort = () => failOnce(new Error("The SFTP operation was interrupted."));
          if (signal.aborted) return abort();
          signal.addEventListener("abort", abort, { once: true });
          client.once("error", failOnce);
          client.once("ready", () => {
            client.sftp((sftpError, sftp) => {
              if (sftpError) return failOnce(sftpError);
              operation(sftp).then(
                (value) => {
                  if (settled) return;
                  settled = true;
                  cleanup();
                  client.end();
                  resolve(value);
                },
                (error) => failOnce(error),
              );
            });
          });
          client.connect({
            host,
            port,
            username,
            password: destination.password,
            readyTimeout: 30_000,
            hostVerifier: (key: Buffer | string) => {
              const bytes = Buffer.isBuffer(key) ? key : Buffer.from(key);
              return matchesHostKeyFingerprint(hostKeyFingerprint, bytes);
            },
          });
        }),
      catch: (cause) => fail(message, cause),
    }).pipe(
      Effect.timeoutOption(SFTP_OPERATION_TIMEOUT),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(fail(message)),
          onSome: (value) => Effect.succeed(value),
        }),
      ),
    );
  const ensureDir = (sftp: import("ssh2").SFTPWrapper, dir: string) =>
    new Promise<void>((resolve, reject) => {
      const segments = trimSlashes(dir).split("/").filter(Boolean);
      let index = 0;
      const next = () => {
        if (index >= segments.length) return resolve();
        const current = `/${segments.slice(0, index + 1).join("/")}`;
        index += 1;
        sftp.stat(current, (statError) => {
          if (statError === undefined || statError === null) return next();
          sftp.mkdir(current, (mkdirError) => {
            if (mkdirError === undefined || mkdirError === null) return next();
            sftp.stat(current, (retryError) => {
              if (retryError === undefined || retryError === null) return next();
              reject(mkdirError);
            });
          });
        });
      };
      next();
    });
  return {
    upload: (localFile, path) =>
      withSftp(async (sftp) => {
        const target = remotePath(path);
        await ensureDir(sftp, posixDirname(target));
        await new Promise<void>((resolve, reject) =>
          sftp.fastPut(localFile, target, (error) => (error ? reject(error) : resolve())),
        );
      }, "Could not upload to SFTP."),
    download: (path, localFile) =>
      withSftp(async (sftp) => {
        await NodeFSP.mkdir(NodePath.dirname(localFile), { recursive: true });
        await new Promise<void>((resolve, reject) =>
          sftp.fastGet(remotePath(path), localFile, (error) => (error ? reject(error) : resolve())),
        );
      }, "Could not download from SFTP."),
    remove: (path) =>
      withSftp(async (sftp) => {
        await new Promise<void>((resolve, reject) =>
          sftp.unlink(remotePath(path), (error) => {
            if (error && (error as { code?: number }).code !== 2) return reject(error);
            resolve();
          }),
        );
      }, "Could not remove from SFTP."),
    describe: (path) => `sftp://${host}${remotePath(path)}`,
  };
}

function ftpTransport(destination: RemoteArchiveDestination): RemoteArchiveTransport {
  const parsed = (() => {
    try {
      return new URL(
        destination.url.includes("://") ? destination.url : `ftp://${destination.url}`,
      );
    } catch (cause) {
      throw fail("The FTP address is not valid.", cause);
    }
  })();
  const host = parsed.hostname;
  if (host.length === 0) throw fail("The FTP host is empty.");
  const port = parsed.port.length > 0 ? Number(parsed.port) : 21;
  const secure = parsed.protocol === "ftps:";
  const username =
    destination.username.length > 0 ? destination.username : decodeURIComponent(parsed.username);
  const basePath = trimSlashes(decodeURIComponent(parsed.pathname));
  const remotePath = (path: string) => NodePath.posix.join("/", basePath, ...splitRemotePath(path));
  const withClient = <A>(operation: (client: FtpClient) => Promise<A>, message: string) =>
    Effect.tryPromise({
      try: async () => {
        const client = new FtpClient();
        client.ftp.verbose = false;
        try {
          await client.access({
            host,
            port,
            user: username.length > 0 ? username : "anonymous",
            password: destination.password,
            secure,
          });
          return await operation(client);
        } finally {
          client.close();
        }
      },
      catch: (cause) => fail(message, cause),
    });
  return {
    upload: (localFile, path) =>
      withClient(async (client) => {
        const target = remotePath(path);
        await client.ensureDir(NodePath.posix.dirname(target));
        await client.uploadFrom(localFile, NodePath.posix.basename(target));
      }, "Could not upload to FTP."),
    download: (path, localFile) =>
      withClient(async (client) => {
        await NodeFSP.mkdir(NodePath.dirname(localFile), { recursive: true });
        await client.downloadTo(localFile, remotePath(path));
      }, "Could not download from FTP."),
    remove: (path) =>
      withClient(async (client) => {
        try {
          await client.remove(remotePath(path));
        } catch (cause) {
          // A missing file is already removed.
          if ((cause as { readonly code?: number }).code === 550) return;
          throw cause;
        }
      }, "Could not remove from FTP."),
    describe: (path) => `${parsed.protocol}//${host}${remotePath(path)}`,
  };
}

export function makeRemoteArchiveTransport(
  destination: RemoteArchiveDestination,
): RemoteArchiveTransport {
  switch (destination.protocol) {
    case "webdav":
      return webDavTransport(destination);
    case "sftp":
      return sftpTransport(destination);
    case "ftp":
      return ftpTransport(destination);
    case "smb":
      return localTransport(destination);
  }
}

export { remotePathOf };
