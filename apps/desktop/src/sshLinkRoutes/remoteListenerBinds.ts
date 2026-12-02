import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

export type RemoteListenerBinds = "private" | "exposed" | "unknown";

/** Lists listening TCP sockets on Linux (`ss`, else `netstat`) and macOS/BSD (`netstat`). */
export const REMOTE_LISTENERS_COMMAND = "sh -c 'ss -Hltn 2>/dev/null || netstat -an 2>/dev/null'";

// `ss -Hltn` rows start with the LISTEN state; `netstat -an` rows start with the tcp protocol and
// end with it. Both put the local address in the fourth column.
const listeningLocalAddress = (line: string): string | undefined => {
  const columns = line.trim().split(/\s+/u);
  const first = columns[0]?.toLowerCase() ?? "";
  if (first !== "listen" && !(first.startsWith("tcp") && columns.includes("LISTEN"))) {
    return undefined;
  }
  return columns[3];
};

const hostForPort = (address: string, port: number): string | undefined => {
  for (const separator of [":", "."]) {
    const suffix = `${separator}${port}`;
    if (address.endsWith(suffix)) return address.slice(0, -suffix.length);
  }
  return undefined;
};

/** Classifies where the remote host listens on `port`, from `ss -Hltn` or `netstat -an` output. */
export function remoteListenerBinds(output: string, port: number): RemoteListenerBinds {
  let matched = false;
  for (const line of output.split(/\r?\n/u)) {
    const address = listeningLocalAddress(line);
    if (address === undefined) continue;
    const host = hostForPort(address, port);
    if (host === undefined) continue;
    matched = true;
    if (!isLocalLoopbackHost(host.replace(/%[^\]]*/u, ""))) return "exposed";
  }
  return matched ? "private" : "unknown";
}
