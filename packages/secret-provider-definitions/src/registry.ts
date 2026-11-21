import { makeSecretProviderDefinitionRegistry } from "@thehalfmoon/secret-provider-core/shared/definition";
import * as OnePassword from "@thehalfmoon/secret-provider-onepassword/shared/definition";

export const builtInSecretProviderDefinitions = makeSecretProviderDefinitionRegistry([
  OnePassword.definition,
]);
