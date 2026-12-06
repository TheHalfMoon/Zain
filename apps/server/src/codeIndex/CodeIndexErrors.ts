import * as Schema from "effect/Schema";

export class CodeIndexError extends Schema.TaggedError<CodeIndexError>()("CodeIndexError", {
  code: Schema.String,
  detail: Schema.String,
  httpStatus: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    return `${this.code}: ${this.detail}`;
  }
}

export const isCodeIndexError = Schema.is(CodeIndexError);
