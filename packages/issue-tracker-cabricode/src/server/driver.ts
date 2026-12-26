import type { IssueCapabilities, StandaloneIssueTrackerDescriptor } from "@t3tools/contracts/issue";

import { CABRICODE_HOST, CABRICODE_KIND } from "../shared/issueUrl.ts";

export const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: CABRICODE_KIND,
  displayName: "CabriCode",
  host: CABRICODE_HOST,
  scopeNoun: "scope",
  credential: {
    label: "API key",
    helpUrl: null,
    fields: [{ key: "server", label: "Server", placeholder: "https://cloud.example.com" }],
  },
};

export const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  events: true,
  search: true,
  // Nothing can author a template before the Admin Dashboard.
  templates: false,
  // The contract needs each change request's title and state; the cloud stores only its URL.
  linkedPullRequests: false,
};
