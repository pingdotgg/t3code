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
  const target = `${sourceControlClients.get(pr.provider).changeRequest.singular} link`;
  if (pr.title === null) copyTextWithHaptic(pr.url, { target });
  else
    copyTextWithHaptic(changeRequestTitleLinkHtml({ ...pr, title: pr.title }), {
      target,
      html: true,
    });
}

// Absent from Android builds made before shareHtmlText existed; those fall back to React Native's Share.
const nativeControls =
  Platform.OS === "android"
    ? requireOptionalNativeModule<{
        shareHtmlText?: (text: string, html: string, title: string) => Promise<void>;
      }>("T3NativeControls")
    : null;

export function sharePullRequestLink(pr: PullRequestLink & { readonly title: string }) {
  const name = `${pr.title} #${pr.number}`;
  const text = `${name}\n${pr.url}`;
  const shared = nativeControls?.shareHtmlText
    ? nativeControls.shareHtmlText(text, changeRequestTitleLinkHtml(pr), pr.title)
    : // Android ignores `url`; on iOS `url` keeps the link preview and `message` adds the title.
      Share.share(
        Platform.OS === "ios"
          ? { url: pr.url, message: name, title: pr.title }
          : { message: text, title: pr.title },
      );
  shared.catch((cause: unknown) => console.error("Failed to share pull request link.", cause));
}
