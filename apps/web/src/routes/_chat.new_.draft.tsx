import { openProjectDraftLink } from "@t3tools/client-runtime/project-draft-link";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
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
  const openedRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const start = useEffectEvent((query: string) =>
    openProjectDraftLink({
      search: query,
      resolve: m,
      locale,
      registry: appAtomRegistry,
      environmentCatalog,
      environmentShell,
      environmentSession,
      expectsPrimary: expectsPrimaryEnvironment(),
      fail: setError,
      open: ({ target, prompt }) => {
        if (openedRef.current) return;
        openedRef.current = true;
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
    }),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follow the link only while its history entry is mounted
  useEffect(() => start(search), [search]);
  return error === null ? (
    <LinkPage title={gt`Opening the link...`} />
  ) : (
    <LinkPage title={gt`Could not open the link`} description={error} />
  );
}

export const Route = createFileRoute("/_chat/new_/draft")({ component: ProjectDraftRoute });
