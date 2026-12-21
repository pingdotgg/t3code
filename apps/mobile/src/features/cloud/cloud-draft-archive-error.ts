import { markedTextEnglish, type MarkedText } from "@t3tools/client-runtime/errors";
import * as Schema from "effect/Schema";
import { msg, plural, part } from "gt-react-native";

export class CloudDraftArchiveError extends Schema.TaggedError<CloudDraftArchiveError>()(
  "CloudDraftArchiveError",
  {
    environmentCount: Schema.Number,
    hasAccountId: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [
      msg`${plural(
        { count: this.environmentCount },
        {
          one: part`Could not preserve local drafts for ${{ count: this.environmentCount }} cloud environment before sign-out.`,
          other: part`Could not preserve local drafts for ${{ count: this.environmentCount }} cloud environments before sign-out.`,
        },
      )}`,
    ];
  }
}
