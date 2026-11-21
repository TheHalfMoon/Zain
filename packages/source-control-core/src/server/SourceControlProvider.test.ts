import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:T3Tools/zain.git", "T3Tools/zain"],
  ["github.com:T3Tools/zain.git", "T3Tools/zain"],
  ["gitlab.com:T3Tools/platform/zain", "T3Tools/platform/zain"],
  ["https://github.com/T3Tools/zain.git", "T3Tools/zain"],
  ["C:/repos/zain", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
