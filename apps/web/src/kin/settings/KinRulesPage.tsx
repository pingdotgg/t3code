import { useAtomValue } from "@effect/atom-react";
import {
  KIN_RULES_COPY,
  KIN_RULES_NO_EDITS,
  createKinRulesEditor,
  kinRulesProblem,
  kinRulesView,
  type KinRulesEditor,
  type KinRulesView,
} from "@t3tools/client-runtime/kin/kinRules";
import { KIN_FORM_DISCARD } from "@t3tools/client-runtime/kin/kinWorkForms";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { KinMemoryRules } from "@t3tools/contracts";
import { useBlocker } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { useId, useState, type KeyboardEvent } from "react";

import { Button } from "../../components/ui/button";
import { Textarea } from "../../components/ui/textarea";
import { requestConfirmDialog } from "../../confirmDialog";
import { namedClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { isMacPlatform } from "../../lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAtomCommand } from "../../state/use-atom-command";
import { KinConfirm } from "../KinConfirm";
import { kinClient } from "../kinClient";
import { KinGateView } from "../KinWorkParts";
import { useKinGate } from "../useKinHost";
import {
  KinSettingsEmpty,
  KinSettingsLoadFailed,
  KinSettingsLoading,
  KinSettingsPage,
  KinSettingsSection,
} from "./KinSettingsLayout";
import type { KinSettingsTarget } from "./kinSettingsTarget";

/** Lines the editor shows before it scrolls: a long rulebook scrolls inside, the page stays put. */
const EDITOR_ROWS = 18;

/** The standing rules every agent follows: the owner's alone, to read and to change. */
export function KinRulesPage(props: KinSettingsTarget) {
  const gate = useKinGate(
    kinClient.memorySaveRules.permissionStateAtom(props.environmentId),
    props.environmentId,
  );
  return gate === null ? (
    <KinRulesBody {...props} />
  ) : (
    <KinGateView
      gate={gate}
      refused={{ title: KIN_RULES_COPY.ownerOnly, detail: KIN_RULES_COPY.ownerOnlyDetail }}
      label={KIN_RULES_COPY.title}
    />
  );
}

function KinRulesBody({ environmentId, orgId }: KinSettingsTarget) {
  const rulesAtom = kinClient.memoryRules({ environmentId, input: { orgId } });
  const result = useAtomValue(rulesAtom);
  const saveRules = useAtomCommand(kinClient.memorySaveRules, { reportFailure: false });
  const [edits, setEdits] = useState(KIN_RULES_NO_EDITS);
  const [editor] = useState(() =>
    createKinRulesEditor({
      orgId,
      device: "browser",
      save: (input) => saveRules({ environmentId, input }),
      update: setEdits,
      refresh: () => appAtomRegistry.refresh(rulesAtom),
    }),
  );
  const [withdrawing, setWithdrawing] = useState(false);
  // What was last read stays up while it is read again, and the draft stays over it.
  const read = Option.getOrNull(AsyncResult.value(result));
  const view = read === null ? null : kinRulesView(read, edits);
  const dirty = view?.dirty === true;
  // Leaving with unsaved rules, by Settings' own menu, its close, a link or the tab, asks first.
  useBlocker({
    shouldBlockFn: async () =>
      dirty &&
      !(await (requestConfirmDialog(KIN_FORM_DISCARD.title, { variant: "destructive" }) ??
        Promise.resolve(false))),
    enableBeforeUnload: () => dirty,
  });

  if (read === null || view === null) {
    const problem = AsyncResult.isFailure(result)
      ? kinRulesProblem(squashAtomCommandFailure(result), KIN_RULES_COPY.loadFailed, "browser")
      : null;
    return (
      <KinSettingsPage purpose={KIN_RULES_COPY.purpose}>
        <KinSettingsSection>
          {problem === null ? (
            <KinSettingsLoading rows={4} />
          ) : problem.retry ? (
            <KinSettingsLoadFailed onRetry={() => appAtomRegistry.refresh(rulesAtom)}>
              {problem.text}
            </KinSettingsLoadFailed>
          ) : (
            <KinSettingsEmpty>
              <span role="alert">{problem.text}</span>
            </KinSettingsEmpty>
          )}
        </KinSettingsSection>
      </KinSettingsPage>
    );
  }

  const save = async (confirmed = false) => {
    if ((await editor.save(read, edits, confirmed)) === "ask") setWithdrawing(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const mac = isMacPlatform(navigator.platform);
    if (event.key.toLowerCase() !== "s" || !(mac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    void save();
  };
  return (
    <div className="contents" onKeyDown={onKeyDown}>
      <KinSettingsPage purpose={KIN_RULES_COPY.purpose}>
        {view.changed === null ? null : (
          <KinRulesCurrent changed={view.changed} onTakeCurrent={() => editor.takeCurrent(read)} />
        )}
        <KinRulesEditorSection
          view={view}
          editor={editor}
          held={view.held}
          onSave={() => void save()}
        />
      </KinSettingsPage>
      <KinConfirm
        ask={
          withdrawing
            ? {
                title: KIN_RULES_COPY.withdraw.title,
                detail: KIN_RULES_COPY.withdraw.detail,
                action: KIN_RULES_COPY.withdraw.action,
                destructive: true,
              }
            : null
        }
        onConfirm={() => void save(true)}
        onClose={() => setWithdrawing(false)}
      />
    </div>
  );
}

/** The owner's text, what is known about the rules, and Save. */
function KinRulesEditorSection(props: {
  readonly view: KinRulesView;
  readonly editor: KinRulesEditor;
  readonly held: KinMemoryRules;
  readonly onSave: () => void;
}) {
  const { view } = props;
  const statusId = useId();
  const factsId = useId();
  const stale = view.changed !== null;
  return (
    <KinSettingsSection
      plain
      {...(stale ? { title: KIN_RULES_COPY.stale.yours } : {})}
      description={
        view.empty ? (
          KIN_RULES_COPY.empty
        ) : view.facts.length === 0 ? undefined : (
          <span id={factsId} className="flex flex-col">
            {view.facts.map((line) => (
              <span key={line}>{line}</span>
            ))}
          </span>
        )
      }
      problem={view.tooLarge ?? view.problem?.text ?? null}
    >
      <Textarea
        aria-label={KIN_RULES_COPY.title}
        aria-describedby={view.empty ? statusId : `${factsId} ${statusId}`}
        aria-invalid={view.tooLarge !== null || undefined}
        placeholder={KIN_RULES_COPY.placeholder}
        rows={EDITOR_ROWS}
        spellCheck
        value={view.text}
        onChange={(event) => props.editor.type(props.held, event.currentTarget.value)}
      />
      <div className="flex min-h-8 items-center justify-end gap-3 pt-1">
        <p id={statusId} role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
          {view.status}
        </p>
        <Button size="sm" disabled={!view.canSave} onClick={props.onSave}>
          {view.saving ? KIN_RULES_COPY.saving : KIN_RULES_COPY.save}
        </Button>
      </div>
    </KinSettingsSection>
  );
}

/** After a save found the rules changed: the current rules, read-only, to copy from or take. */
function KinRulesCurrent(props: {
  readonly changed: NonNullable<KinRulesView["changed"]>;
  readonly onTakeCurrent: () => void;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: namedClipboardTarget(KIN_RULES_COPY.stale.current),
  });
  const [discarding, setDiscarding] = useState(false);
  const empty = props.changed.text.trim() === "";
  return (
    <KinSettingsSection
      plain
      title={KIN_RULES_COPY.stale.title}
      description={<span role="alert">{KIN_RULES_COPY.stale.detail(props.changed.who)}</span>}
    >
      {empty ? (
        <p className="px-1 text-sm text-muted-foreground">{KIN_RULES_COPY.stale.emptyCurrent}</p>
      ) : (
        <Textarea
          aria-label={KIN_RULES_COPY.stale.current}
          readOnly
          rows={8}
          value={props.changed.text}
        />
      )}
      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
        {empty ? null : (
          <Button size="sm" variant="outline" onClick={() => copyToClipboard(props.changed.text)}>
            {isCopied ? KIN_RULES_COPY.stale.copied : KIN_RULES_COPY.stale.copy}
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => setDiscarding(true)}>
          {KIN_RULES_COPY.stale.discard}
        </Button>
      </div>
      <KinConfirm
        ask={
          discarding
            ? {
                title: KIN_FORM_DISCARD.title,
                detail: KIN_RULES_COPY.stale.discardDetail,
                action: KIN_FORM_DISCARD.discard,
                cancel: KIN_FORM_DISCARD.keep,
                destructive: true,
              }
            : null
        }
        onConfirm={props.onTakeCurrent}
        onClose={() => setDiscarding(false)}
      />
    </KinSettingsSection>
  );
}
