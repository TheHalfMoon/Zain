import type { APIRoute } from "astro";

import { buildZainProjectFileJsonSchema } from "@thehalfmoon/shared/zainProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildZainProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
