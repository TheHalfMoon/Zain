import type { EnvironmentId, ModelRouteSummary } from "@thehalfmoon/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@thehalfmoon/client-runtime/state/runtime";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useEffect, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  fetchEditorCompletionStatus,
  useEditorCompletionTelemetry,
} from "../editor/editorCompletionClient";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import {
  canProbeModelRoute,
  CLIENT_DEFAULT_MODEL_ROUTES,
  formatModelRouteProbeLine,
  formatModelRouteSourceNote,
} from "./ModelGatewaySettings.logic";

/**
 * Z-11 sketch: list model gateway routes with probe status and data_classes_allowed.
 * Refresh calls modelGateway.listRoutes; Probe runs modelGateway.probeRoute for locals.
 */
export function ModelGatewaySettingsSection({ environmentId }: { environmentId: EnvironmentId }) {
  const listRoutes = useAtomCommand(serverEnvironment.listModelGatewayRoutes, {
    reportFailure: false,
  });
  const probeRoute = useAtomCommand(serverEnvironment.probeModelGatewayRoute, {
    reportFailure: false,
  });
  const [routes, setRoutes] = useState<ReadonlyArray<ModelRouteSummary>>(
    CLIENT_DEFAULT_MODEL_ROUTES,
  );
  const [sourceNote, setSourceNote] = useState(
    `${formatModelRouteSourceNote("provisional")} Refresh to load from the connected environment.`,
  );
  const [busy, setBusy] = useState<"list" | "probe" | null>(null);
  const [probingRouteId, setProbingRouteId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const localFimEnabled = useClientSettings((s) => s.localFimCompletionEnabled);
  const allowFimAboveThreshold = useClientSettings((s) => s.localFimAllowAboveLatencyThreshold);
  const fimTelemetry = useEditorCompletionTelemetry();

  // oxlint-disable-next-line zain/no-unreasoned-state-sync -- loads measured local FIM latency and probe status for Settings
  useEffect(() => {
    const controller = new AbortController();
    void fetchEditorCompletionStatus(controller.signal).catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, []);

  const refresh = async () => {
    if (busy !== null) return;
    setBusy("list");
    setError(null);
    try {
      const result = await listRoutes({ environmentId, input: {} });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setError(String(squashAtomCommandFailure(result)));
          setRoutes(CLIENT_DEFAULT_MODEL_ROUTES);
          setSourceNote(
            "modelGateway.listRoutes unavailable: showing client defaults until the environment reconnects.",
          );
        }
        return;
      }
      setRoutes(result.value.routes);
      setSourceNote(formatModelRouteSourceNote(result.value.source));
    } finally {
      setBusy(null);
    }
  };

  const probe = async (routeId: string) => {
    if (busy !== null) return;
    setBusy("probe");
    setProbingRouteId(routeId);
    setError(null);
    try {
      const result = await probeRoute({ environmentId, input: { routeId } });
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          setError(String(squashAtomCommandFailure(result)));
        }
        return;
      }
      const listed = await listRoutes({ environmentId, input: {} });
      if (listed._tag === "Failure") {
        if (!isAtomCommandInterrupted(listed)) {
          setRoutes((current) =>
            current.map((route) => (route.id === routeId ? result.value.route : route)),
          );
          setError(String(squashAtomCommandFailure(listed)));
        }
        return;
      }
      setRoutes(listed.value.routes);
      setSourceNote(formatModelRouteSourceNote(listed.value.source));
    } finally {
      setBusy(null);
      setProbingRouteId(null);
    }
  };

  return (
    <SettingsSection
      id={searchableSetting("model-gateway-routes").id}
      title={searchableSetting("model-gateway-routes").title}
      headerAction={
        <Button
          size="icon-xs"
          variant="ghost-muted"
          onClick={() => void refresh()}
          disabled={busy !== null}
          aria-label="Refresh model gateway routes"
        >
          <RefreshIcon refreshing={busy === "list"} />
        </Button>
      }
    >
      <div className="grid gap-1 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          Zain routes private code only to founder-authorized model endpoints. Probe results are
          measured, never assumed from a model name. Use Probe on a local OpenAI-compatible route;
          hosted agents refuse probe.
        </p>
        <p className="text-xs text-muted-foreground">{sourceNote}</p>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      {routes.map((route) => (
        <SettingsRow
          key={route.id}
          title={route.label}
          description={`${route.kind} · ${route.id} · data classes ${route.data_classes_allowed.join(", ")} · ${formatModelRouteProbeLine(route.probe)}`}
          control={
            canProbeModelRoute(route) ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => void probe(route.id)}
                disabled={busy !== null}
                aria-label={`Probe ${route.label}`}
              >
                {probingRouteId === route.id ? "Probing…" : "Probe"}
              </Button>
            ) : undefined
          }
        />
      ))}
      <SettingsRow
        title="Local FIM Tab Completion (Z-12)"
        description={`Local-only completions via ${fimTelemetry.recommendedModel} · fim probe ${fimTelemetry.fimProbe} · ${
          fimTelemetry.sampleCount > 0
            ? `p50 ${fimTelemetry.p50Ms ?? 0}ms / p95 ${fimTelemetry.p95Ms ?? 0}ms (${fimTelemetry.sampleCount} samples)`
            : `threshold p50 <= ${fimTelemetry.thresholdP50Ms}ms`
        }${fimTelemetry.autoDisabledReason ? ` · ${fimTelemetry.autoDisabledReason}` : ""}`}
        control={
          <Switch
            checked={localFimEnabled}
            onCheckedChange={(checked) => {
              void updateClientSettings({ localFimCompletionEnabled: Boolean(checked) });
            }}
            aria-label="Enable local FIM tab completion"
          />
        }
      />
      {fimTelemetry.autoDisabled ? (
        <SettingsRow
          title="Override GATE-PERF-07 latency pause"
          description="Keep local FIM enabled even when measured p50 latency exceeds 600 ms on this hardware."
          control={
            <Switch
              checked={allowFimAboveThreshold}
              onCheckedChange={(checked) => {
                void updateClientSettings({
                  localFimAllowAboveLatencyThreshold: Boolean(checked),
                });
              }}
              aria-label="Allow local FIM above 600ms p50 threshold"
            />
          }
        />
      ) : null}
    </SettingsSection>
  );
}
