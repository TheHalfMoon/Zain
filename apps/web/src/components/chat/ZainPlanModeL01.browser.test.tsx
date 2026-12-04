import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  type ProviderInteractionMode,
} from "@thehalfmoon/contracts";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => vi.fn()) as never,
}));

import { ComposerFooterModeControls } from "./ComposerFooterControls";
import { ProposedPlanCard } from "./ProposedPlanCard";
import { runtimeModeConfig, runtimeModeOptions } from "./runtimeModeConfig";

const options = runtimeModeOptions.map((mode) => ({ mode, ...runtimeModeConfig[mode] }));

function InteractivePlanHarness() {
  const [interactionMode, setInteractionMode] = useState<ProviderInteractionMode>("default");
  return (
    <ComposerFooterModeControls
      showInteractionModeToggle
      interactionMode={interactionMode}
      runtimeMode="approval-required"
      runtimeModeOptions={options}
      onToggleInteractionMode={() =>
        setInteractionMode((current) => (current === "plan" ? "default" : "plan"))
      }
      onRuntimeModeChange={vi.fn()}
    />
  );
}

describe("Zain Plan Mode (L-01 / PL-01)", () => {
  it("enables planModeEnabled by default in UnifiedSettings", () => {
    expect(DEFAULT_UNIFIED_SETTINGS.planModeEnabled).toBe(true);
  });

  it("toggles Plan mode with an explicit not-yet-enforced disclosure badge and tooltip", async () => {
    await using screen = await render(<InteractivePlanHarness />, { router: false });

    const enterPlanBtn = screen.getByRole("button", {
      name: /not yet enforced/i,
    });
    expect(enterPlanBtn.element().getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(enterPlanBtn);

    const exitPlanBtn = screen.getByRole("button", {
      name: /Plan mode \(not yet enforced/i,
    });
    expect(exitPlanBtn.element().getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("plan-mode-unenforced-badge").element().textContent).toContain(
      "Unenforced",
    );
  });

  it("renders ProposedPlanCard with clear instruction-only unenforced disclosure", async () => {
    await using screen = await render(
      <ProposedPlanCard
        planMarkdown={"# Verification Plan\n- Inspect core policy\n- Verify read-only deferral\n"}
        environmentId={EnvironmentId.make("plan-test-env")}
        cwd="/workspace"
        workspaceRoot="/workspace"
      />,
    );

    const badge = screen.getByTestId("proposed-plan-unenforced-badge");
    await expect.element(badge).toBeVisible();
    await expect.element(badge).toHaveTextContent("Not yet enforced · Instruction-only");
  });
});
