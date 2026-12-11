import { changeRequestTitleLinkHtml } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { Platform, Share } from "react-native";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";

interface PullRequestLink {
  readonly url: string;
  readonly title: string;
  readonly number: number;
  readonly provider?: string | undefined;
}

export function copyPullRequestTitleLink(pr: PullRequestLink) {
  copyTextWithHaptic(changeRequestTitleLinkHtml(pr), {
    target: `${sourceControlClients.get(pr.provider).changeRequest.singular} link`,
    html: true,
  });
}

export function copyPullRequestUrl(pr: Pick<PullRequestLink, "url" | "provider">) {
  copyTextWithHaptic(pr.url, {
    target: `${sourceControlClients.get(pr.provider).changeRequest.singular} URL`,
  });
}

export function sharePullRequestLink(pr: PullRequestLink) {
  // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
  Share.share(
    Platform.OS === "ios"
      ? { url: pr.url, title: pr.title }
      : { message: `${pr.title} #${pr.number}\n${pr.url}`, title: pr.title },
  ).catch((cause: unknown) => console.error("Failed to share pull request link.", cause));
}
