import { changeRequestTitleLinkHtml } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Platform, Share } from "react-native";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

interface PullRequestLink {
  readonly url: string;
  readonly title: string | null;
  readonly number: number;
  readonly provider?: string | undefined;
}

/** Copies a link named by the title; the bare URL until the title is known. */
export function copyPullRequestLink(pr: PullRequestLink) {
  const target = `${sourceControlClients.get(pr.provider).changeRequest.singular} link`;
  if (pr.title === null) copyTextWithHaptic(pr.url, { target });
  else
    copyTextWithHaptic(changeRequestTitleLinkHtml({ ...pr, title: pr.title }), {
      target,
      html: true,
    });
}

export function sharePullRequestLink(pr: PullRequestLink & { readonly title: string }) {
  // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
  Share.share(
    Platform.OS === "ios"
      ? { url: pr.url, title: pr.title }
      : { message: `${pr.title} #${pr.number}\n${pr.url}`, title: pr.title },
  ).catch((cause: unknown) => console.error("Failed to share pull request link.", cause));
}
