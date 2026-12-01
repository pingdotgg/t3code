import type { EnvironmentId } from "@t3tools/contracts";
import { normalizeMarkdownLinkDestination } from "@t3tools/shared/markdownLinks";
import { memo, useMemo } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { openThreadPullRequest } from "../thread/git/threadGit.ts";

const WEB_URL = /^(?:https?:)?\/\//i;

/**
 * Markdown from a pull request or issue, its links opened like apps/mobile's useOpenPullRequest:
 * a change request in a project here opens in the app, other web links in Safari.
 */
export const ForgeMarkdown = memo(function ForgeMarkdown(props: { readonly text: string }) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as
    | { readonly environmentId?: EnvironmentId; readonly projectId?: string }
    | undefined;
  const environmentId = params?.environmentId;
  const projectId = params?.projectId;
  const onLinkPress = useMemo(
    () => (href: string) => {
      const url = normalizeMarkdownLinkDestination(href);
      if (WEB_URL.test(url)) {
        const web = url.startsWith("//") ? `https:${url}` : url;
        if (environmentId === undefined || projectId === undefined) openUrl(web);
        else openThreadPullRequest(navigation, { environmentId, projectId }, web);
      } else if (/^(?:mailto|tel):/i.test(url)) {
        openUrl(url);
      }
    },
    [navigation, environmentId, projectId],
  );
  return <Markdown text={props.text} onLinkPress={onLinkPress} />;
});
