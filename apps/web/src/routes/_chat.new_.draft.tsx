import { useAtomSubscribe } from "@effect/atom-react";
import { resolveProjectDraftLink } from "@t3tools/client-runtime/project-draft-link";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useRef, useState } from "react";
import { LinkPage } from "../components/promptLinks/NewThreadLinkView";
import {
  showLinkedPromptNotice,
  warnAboutHiddenCharacters,
} from "../components/promptLinks/linkedPrompt";
import { useRawLocationSearch } from "../components/promptLinks/useRawLocationSearch";
import { environmentCatalog } from "../connection/catalog";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";
import { useFormattingLocale } from "../i18n/I18nProvider";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSession } from "../state/session";
import { environmentShell, expectsPrimaryEnvironment } from "../state/shell";

function ProjectDraftRoute() {
  const key = useLocation({ select: (location) => location.state.__TSR_key });
  return <ProjectDraftLink key={key} search={useRawLocationSearch()} />;
}

function ProjectDraftLink({ search }: { readonly search: string }) {
  const m = useMessages();
  const gt = useGT();
  const locale = useFormattingLocale();
  const handleNewThread = useNewThreadHandler();
  const consumedRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [resolution] = useState(() =>
    Atom.make(
      resolveProjectDraftLink({
        search,
        resolve: m,
        locale,
        registry: appAtomRegistry,
        environmentCatalog,
        environmentShell,
        environmentSession,
        expectsPrimary: expectsPrimaryEnvironment(),
      }),
    ),
  );
  useAtomSubscribe(
    resolution,
    (result) => {
      if (!AsyncResult.isSuccess(result) || consumedRef.current) return;
      consumedRef.current = true;
      const resolved = result.value;
      if (!resolved.ok) return setError(resolved.error);
      const { target, prompt } = resolved.value.link;
      void handleNewThread(target, {
        freshDraft: true,
        environmentSelection: "manual",
        replace: true,
        ...(prompt ? { prompt: prompt.text } : {}),
      })
        .catch(() => null)
        .then((opened) => {
          if (!opened) setError(gt`T3 Code could not open a new thread.`);
          else if (prompt) {
            warnAboutHiddenCharacters(prompt, m);
            showLinkedPromptNotice(m);
          }
        });
    },
    { immediate: true },
  );
  return error === null ? (
    <LinkPage title={gt`Opening the link...`} />
  ) : (
    <LinkPage title={gt`Could not open the link`} description={error} />
  );
}

export const Route = createFileRoute("/_chat/new_/draft")({ component: ProjectDraftRoute });
