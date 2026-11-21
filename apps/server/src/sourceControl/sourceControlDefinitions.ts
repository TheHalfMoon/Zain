import * as AzureDevOpsDriver from "@thehalfmoon/source-control-azure-devops/server/driver";
import * as BitbucketDriver from "@thehalfmoon/source-control-bitbucket/server/driver";
import { builtInSourceControlDefinitions } from "@thehalfmoon/source-control-definitions/registry";
import * as ForgejoDriver from "@thehalfmoon/source-control-forgejo/server/driver";
import * as GitCafeDriver from "@thehalfmoon/source-control-gitcafe/server/driver";
import * as GitHubDriver from "@thehalfmoon/source-control-github/server/driver";
import * as GitLabDriver from "@thehalfmoon/source-control-gitlab/server/driver";

/** In the shared registry's order, which is the order hosts are listed and probed in. */
export const BUILT_IN_SOURCE_CONTROL_DRIVER_LIST = [
  GitHubDriver.driver,
  GitLabDriver.driver,
  GitCafeDriver.driver,
  ForgejoDriver.driver,
  BitbucketDriver.driver,
  AzureDevOpsDriver.driver,
] as const;

export const sourceControlDefinitions = builtInSourceControlDefinitions;
