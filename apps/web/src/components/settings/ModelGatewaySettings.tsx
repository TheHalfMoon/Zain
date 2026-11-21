import type { EnvironmentId, ModelRouteSummary } from "@thehalfmoon/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@thehalfmoon/client-runtime/state/runtime";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import { useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import {
  CLIENT_DEFAULT_MODEL_ROUTES,
  formatModelRouteProbeLine,
  formatModelRouteSourceNote,
} from "./ModelGatewaySettings.logic";

/**
 * Z-11 sketch: list model gateway routes with probe status and data_classes_allowed.
 * Refresh calls modelGateway.listRoutes; until then (or on failure) shows client defaults.
 */
export function ModelGatewaySettingsSection({ environmentId }: { environmentId: EnvironmentId }) {
  const listRoutes = useAtomCommand(serverEnvironment.listModelGatewayRoutes, {
    reportFailure: false,
  });
  const [routes, setRoutes] = useState<ReadonlyArray<ModelRouteSummary>>(
    CLIENT_DEFAULT_MODEL_ROUTES,
  );
  const [sourceNote, setSourceNote] = useState(
    `${formatModelRouteSourceNote("provisional")} Refresh to load from the connected environment.`,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    if (busy) return;
    setBusy(true);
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
      setBusy(false);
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
          disabled={busy}
          aria-label="Refresh model gateway routes"
        >
          <RefreshIcon refreshing={busy} />
        </Button>
      }
    >
      <div className="grid gap-1 px-4 py-3">
        <p className="text-sm text-muted-foreground">
          Zain routes private code only to founder-authorized model endpoints. Probe results are
          measured, never assumed from a model name. Editing data classes and live probes land in a
          later increment.
        </p>
        <p className="text-xs text-muted-foreground">{sourceNote}</p>
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      {routes.map((route) => (
        <SettingsRow
          key={route.id}
          title={route.label}
          description={`${route.kind} · ${route.id} · data classes ${route.data_classes_allowed.join(", ")} · ${formatModelRouteProbeLine(route.probe)}`}
        />
      ))}
    </SettingsSection>
  );
}
