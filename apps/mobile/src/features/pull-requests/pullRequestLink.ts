import { changeRequestTitleLinkHtml } from "@t3tools/client-runtime/change-request-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { requireOptionalNativeModule } from "expo";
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
  copyTextWithHaptic(pr.url, {
    target: `${sourceControlClients.get(pr.provider).changeRequest.singular} link`,
    ...(pr.title === null ? {} : { html: changeRequestTitleLinkHtml({ ...pr, title: pr.title }) }),
  });
}

// Absent from Android builds made before shareHtmlText existed; those fall back to React Native's Share.
const nativeControls =
  Platform.OS === "android"
    ? requireOptionalNativeModule<{
        shareHtmlText?: (text: string, html: string, title: string) => Promise<void>;
      }>("T3NativeControls")
    : null;

/** Shares a link named by the title; the bare URL until the title is known. */
export function sharePullRequestLink(pr: PullRequestLink) {
  if (pr.title === null) {
    // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
    Share.share(Platform.OS === "ios" ? { url: pr.url } : { message: pr.url }).catch(
      (cause: unknown) => console.error("Failed to share pull request link.", cause),
    );
    return;
  }
  const title = pr.title;
  const name = `${pr.title} #${pr.number}`;
  const text = `${name}\n${pr.url}`;
  const shared = nativeControls?.shareHtmlText
    ? nativeControls.shareHtmlText(text, changeRequestTitleLinkHtml({ ...pr, title }), title)
    : // Android ignores `url`; on iOS `url` keeps the link preview and `message` adds the title.
      Share.share(
        Platform.OS === "ios" ? { url: pr.url, message: name, title } : { message: text, title },
      );
  shared.catch((cause: unknown) => console.error("Failed to share pull request link.", cause));
}
