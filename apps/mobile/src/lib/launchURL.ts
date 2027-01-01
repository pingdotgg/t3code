import { Linking } from "react-native";

let reading: Promise<string | null> | undefined;
let answer: { readonly url: string | null } | undefined;

/** The URL that launched the app. `index.ts` asks first, so the answer is there when App mounts. */
export function readLaunchURL(): Promise<string | null> {
  reading ??= Linking.getInitialURL().then((url) => {
    answer = { url: url ?? null };
    return answer.url;
  });
  return reading;
}

/** What `readLaunchURL` resolved to, or undefined while it has not. */
export const knownLaunchURL = () => answer;
