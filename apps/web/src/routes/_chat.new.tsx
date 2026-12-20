import { parseNewThreadLink } from "@t3tools/client-runtime/prompt-links";
import { createFileRoute } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";
import { NewThreadLinkView } from "../components/promptLinks/NewThreadLinkView";
import { useRawLocationSearch } from "../components/promptLinks/useRawLocationSearch";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { useFormattingLocale } from "../i18n/I18nProvider";

function NewThreadLinkRoute() {
  const search = useRawLocationSearch();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const parsed = parseNewThreadLink(search, resolve, { locale });
  if (!parsed.ok) {
    return (
      <SidebarInset className="h-(--app-viewport-height) min-h-0 overflow-hidden overscroll-y-none">
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <EmptyTitle>
              <T>Could not open the link</T>
            </EmptyTitle>
            <EmptyDescription>{parsed.error}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </SidebarInset>
    );
  }
  return <NewThreadLinkView key={search} link={parsed.value} />;
}

export const Route = createFileRoute("/_chat/new")({
  component: NewThreadLinkRoute,
});
