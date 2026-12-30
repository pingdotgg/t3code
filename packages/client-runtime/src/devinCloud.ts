import type { DevinCloudGateVerdict, DevinSshHost } from "@t3tools/contracts/devinCloud";

/**
 * Pure Devin Cloud UI logic, shared by clients: parsing the free-text
 * lists the forms collect and the acceptance rule for a gated proposal.
 * Acceptance is never implicit: a blocked verdict cannot be accepted,
 * and an unblocked one still needs the person's explicit approval.
 */

/** One entry per line or comma; blanks and duplicates drop out. */
export function parseDevinCloudListInput(value: string): ReadonlyArray<string> {
  return [
    ...new Set(
      value
        .split(/[\n,]/)
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
}

/** A DeepWiki repository name is exactly `owner/repo`. */
export function isDeepWikiRepoName(value: string): boolean {
  const parts = value.trim().split("/");
  return parts.length === 2 && parts.every((part) => part.trim().length > 0 && !/\s/.test(part));
}

export function canAcceptDevinCloudProposal(input: {
  readonly verdict: Pick<DevinCloudGateVerdict, "decision"> | null;
  readonly approved: boolean;
  readonly busy: boolean;
  readonly readOnly: boolean;
}): boolean {
  return (
    !input.readOnly &&
    !input.busy &&
    input.approved &&
    input.verdict !== null &&
    input.verdict.decision !== "blocked"
  );
}

/** Free-text host form fields, as the Settings section collects them. */
export interface DevinSshHostForm {
  readonly label: string;
  readonly host: string;
  readonly user: string;
  readonly port: string;
  readonly identityFile: string;
  readonly remoteCwd: string;
  readonly devinCommand: string;
}

export const emptyDevinSshHostForm: DevinSshHostForm = {
  label: "",
  host: "",
  user: "",
  port: "",
  identityFile: "",
  remoteCwd: "",
  devinCommand: "",
};

export function devinSshHostFormOf(host: DevinSshHost): DevinSshHostForm {
  return {
    label: host.label,
    host: host.host,
    user: host.user ?? "",
    port: host.port === undefined ? "" : String(host.port),
    identityFile: host.identityFile ?? "",
    remoteCwd: host.remoteCwd ?? "",
    devinCommand: host.devinCommand ?? "",
  };
}

/**
 * Form to settings host, or null when a field cannot be one. Mirrors
 * the contract patterns (no leading `-`, no shell syntax in the
 * command) so the UI refuses before the server has to. There is no
 * password field: authentication is the system ssh key/agent only.
 */
export function devinSshHostFromForm(id: string, form: DevinSshHostForm): DevinSshHost | null {
  const label = form.label.trim();
  const host = form.host.trim();
  const user = form.user.trim();
  const portText = form.port.trim();
  const identityFile = form.identityFile.trim();
  const remoteCwd = form.remoteCwd.trim();
  const devinCommand = form.devinCommand.trim();
  if (label.length === 0 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(host)) return null;
  if (user.length > 0 && !/^[A-Za-z0-9._][A-Za-z0-9._-]*$/.test(user)) return null;
  if (devinCommand.length > 0 && !/^[A-Za-z0-9._/~][A-Za-z0-9._/~-]*$/.test(devinCommand))
    return null;
  const port = portText.length === 0 ? undefined : Number(portText);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  return {
    id,
    label,
    host,
    ...(user.length === 0 ? {} : { user }),
    ...(port === undefined ? {} : { port }),
    ...(identityFile.length === 0 ? {} : { identityFile }),
    ...(remoteCwd.length === 0 ? {} : { remoteCwd }),
    ...(devinCommand.length === 0 ? {} : { devinCommand }),
  };
}

/** A stable, unique host id derived from the label, for a new host. */
export function devinSshHostIdFor(
  label: string,
  existing: ReadonlyArray<Pick<DevinSshHost, "id">>,
): string {
  const base =
    label
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "host";
  const taken = new Set(existing.map((host) => host.id));
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
