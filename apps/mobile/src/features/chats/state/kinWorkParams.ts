import type { KinWorkViewId } from "@t3tools/client-runtime/kin/kinWork";
import { KinRecordKey } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type KinWorkParams = {
  readonly environmentId: string;
  readonly orgId: string;
  /** The place that opens: `tasks`, `clients`, `projects`, `docs` or `money`; Tasks otherwise. */
  readonly show?: string;
  /** The client the tasks start narrowed to, or a new task starts under. */
  readonly party?: string;
  readonly partyName?: string;
  readonly project?: string;
  readonly projectName?: string;
  /** `theirs` when a new task is something the client owes. */
  readonly side?: string;
  /** The deal a new promise sits on, from the deal's page. */
  readonly deal?: string;
  readonly dealName?: string;
  /** Tasks starts narrowed to what this person holds, from their page's "See all in Tasks". */
  readonly person?: string;
  /** Tasks starts on this view, such as `waiting` from a project's waiting tasks. */
  readonly view?: string;
};

const decodeKey = Schema.decodeUnknownOption(KinRecordKey);

/** A client or project named in a link: its handle, and the name to show until it is read. */
export function kinWorkRefParam(key: string | undefined, title: string | undefined) {
  const held = Option.getOrNull(decodeKey(key));
  return held === null ? null : { key: held, title: title ?? held };
}

const VIEWS: ReadonlyArray<KinWorkViewId> = ["open", "doing", "waiting", "late", "week", "closed"];

/** A Tasks view named in a link; none for anything else. */
export const kinWorkViewParam = (view: string | undefined) => VIEWS.find((one) => one === view);
