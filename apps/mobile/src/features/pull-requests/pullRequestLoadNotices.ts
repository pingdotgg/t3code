import type { EnvironmentId, MeituanCodeSignInIssue } from "@t3tools/contracts";
import type { UiTranslator } from "@t3tools/shared/uiLocale";
import { msg, part, plural, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export interface PullRequestSignInNoticeItem {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel?: string | undefined;
  readonly issue: MeituanCodeSignInIssue;
  readonly connected: boolean;
}

export interface PullRequestErrorNoticeItem {
  readonly key: string;
  readonly label: string;
  readonly message: string;
  readonly hasProject: boolean;
}

export interface PullRequestSimplifiedErrorItem {
  readonly key: string;
  readonly label: string;
  readonly message: string;
}

export type PullRequestLoadNoticesPlan =
  | { readonly kind: "empty" }
  | {
      readonly kind: "single-sign-in";
      readonly signIn: PullRequestSignInNoticeItem;
    }
  | {
      readonly kind: "collapsed";
      readonly summary: string;
      readonly signIns: readonly PullRequestSignInNoticeItem[];
      readonly errors: readonly PullRequestSimplifiedErrorItem[];
    };

const OFFLINE_ERROR_PATTERN =
  /Failed to fetch remote environment endpoint|无法获取远程环境端点|HttpClientError|Transport error|Environment is not connected|环境未连接|ECONNREFUSED|Network request failed/i;

export function simplifyPullRequestErrorMessage(
  rawMessage: string,
  t: UiTranslator = (message) => message,
): string {
  if (OFFLINE_ERROR_PATTERN.test(rawMessage)) {
    return t("Connection offline");
  }
  return t(rawMessage);
}

/**
 * Collapses multiple pull request load problems (sign-in notices and environment/project errors)
 * into a single expandable summary on Android while keeping every notice and message reachable.
 */
export function groupPullRequestLoadNotices(input: {
  readonly signIns: readonly PullRequestSignInNoticeItem[];
  readonly errors: readonly PullRequestErrorNoticeItem[];
  readonly t?: UiTranslator;
  readonly resolve?: MessageResolver;
}): PullRequestLoadNoticesPlan {
  const t: UiTranslator = input.t ?? ((message) => message);
  const resolve: MessageResolver = input.resolve ?? mSource;
  const { signIns, errors } = input;

  if (signIns.length === 0 && errors.length === 0) {
    return { kind: "empty" };
  }
  if (signIns.length === 1 && errors.length === 0) {
    return { kind: "single-sign-in", signIn: signIns[0]! };
  }

  const simplifiedErrors: PullRequestSimplifiedErrorItem[] = errors.map((item) => ({
    key: item.key,
    label: item.label,
    message: simplifyPullRequestErrorMessage(item.message, t),
  }));

  let summary: string;
  if (signIns.length === 0) {
    const first = simplifiedErrors[0]!;
    if (simplifiedErrors.length === 1) {
      summary = `${first.label}: ${first.message}`;
    } else {
      const allEnvironmentErrors = errors.every((item) => !item.hasProject);
      summary = t(
        allEnvironmentErrors
          ? "{count} environments could not load pull requests"
          : "{count} projects could not load pull requests",
        { count: simplifiedErrors.length },
      );
    }
  } else if (simplifiedErrors.length === 0) {
    const count = signIns.length;
    summary = resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} environment needs sign-in`,
          other: part`${{ count }} environments need sign-in`,
        },
      )}`,
    );
  } else {
    const count = signIns.length + simplifiedErrors.length;
    summary = resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} pull request load issue · sign-in needed`,
          other: part`${{ count }} pull request load issues · sign-in needed`,
        },
      )}`,
    );
  }

  return {
    kind: "collapsed",
    summary,
    signIns,
    errors: simplifiedErrors,
  };
}
