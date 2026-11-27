#!/usr/bin/env node
/** Z-11 capability report: mock HTTP default; --base-url for local Ollama; fail closed. */
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - host-side report CLI.
import * as NodeUtil from "node:util";

import {
  capabilityReportExitCode,
  runCapabilityReport,
} from "../src/modelGateway/CapabilityReportHarness.ts";
import {
  CAPABILITY_REPORT_SCALE,
  SCALED_CAPABILITY_FIXTURES,
} from "../src/modelGateway/CapabilityReportFixtures.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    "base-url": { type: "string" },
    "out-dir": { type: "string" },
    "timeout-ms": { type: "string", default: "2500" },
    model: { type: "string", default: "capability-probe" },
    help: { type: "boolean", default: false },
  },
});

if (values.help) {
  console.log(`Z-11 capability report (${CAPABILITY_REPORT_SCALE.note}: ${SCALED_CAPABILITY_FIXTURES.length}/${CAPABILITY_REPORT_SCALE.contractTarget} fixtures)

Usage:
  node --experimental-strip-types scripts/z11-capability-report.ts [options]

Options:
  --base-url <url>   Live OpenAI-compatible base (e.g. http://127.0.0.1:11434/v1). Omit for mock.
  --out-dir <path>   Report directory (default D:\\\\zain-build\\\\model-gateway)
  --timeout-ms <n>   Per-fixture timeout (default 2500)
  --model <id>       Model id in request bodies (default capability-probe)
  --help             Show this help
`);
  process.exit(0);
}

const timeoutMs = Number.parseInt(values["timeout-ms"] ?? "2500", 10);
if (!Number.isFinite(timeoutMs) || timeoutMs < 50) {
  console.error("timeout-ms must be a number >= 50");
  process.exit(1);
}

const summary = await runCapabilityReport({
  ...(values["base-url"] !== undefined ? { baseUrl: values["base-url"] } : {}),
  ...(values["out-dir"] !== undefined ? { outDir: values["out-dir"] } : {}),
  timeoutMs,
  model: values.model ?? "capability-probe",
});

console.log(
  JSON.stringify(
    {
      scale: summary.scale,
      fixtureCount: summary.fixtureCount,
      contractTarget: summary.contractTarget,
      mode: summary.mode,
      matched: summary.matched,
      mismatched: summary.mismatched,
      csvPath: summary.csvPath,
      jsonPath: summary.jsonPath,
      roles: summary.roles,
    },
    null,
    2,
  ),
);

process.exit(capabilityReportExitCode(summary));
