import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ZainProjectFile, ZAIN_PROJECT_FILE_SCHEMA_URL } from "@thehalfmoon/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const ZainProjectFileFromJson = fromLenientJson(ZainProjectFile);

const decodeZainProjectFile = Schema.decodeExit(ZainProjectFileFromJson);

export function parseZainProjectFile(contents: string): ZainProjectFile | null {
  const decoded = decodeZainProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildZainProjectFileJsonSchema(): Record<string, unknown> {
  const document = Schema.toJsonSchemaDocument(ZainProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: ZAIN_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
