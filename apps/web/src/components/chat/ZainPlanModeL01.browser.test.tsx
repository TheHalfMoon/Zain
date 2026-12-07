import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  computePlanEnforcementDisplay,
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

  it("renders Core PLAN_READONLY enforcement badge and enabled approve button when MEDIATED_ONLY is active", async () => {
    const enforcement = computePlanEnforcementDisplay({
      state: "ACTIVE",
      coreMediated: true,
      coverageStatus: "MEDIATED_ONLY",
    });
    const onApprove = vi.fn();
    await using screen = await render(
      <div>
        <ComposerFooterModeControls
          showInteractionModeToggle
          interactionMode="plan"
          runtimeMode="approval-required"
          runtimeModeOptions={options}
          planEnforcement={enforcement}
          onToggleInteractionMode={vi.fn()}
          onRuntimeModeChange={vi.fn()}
        />
        <ProposedPlanCard
          planMarkdown={"# Active Plan\n- Write spec under plan path\n"}
          environmentId={EnvironmentId.make("plan-test-env")}
          cwd="/workspace"
          workspaceRoot="/workspace"
          planEnforcement={enforcement}
          onApprovePlan={onApprove}
        />
      </div>,
      { router: false },
    );

    await expect
      .element(screen.getByTestId("plan-mode-enforced-badge"))
      .toHaveTextContent("· Core PLAN_READONLY");
    await expect
      .element(screen.getByTestId("proposed-plan-enforced-badge"))
      .toHaveTextContent("Core PLAN_READONLY");
    const approveBtn = screen.getByTestId("proposed-plan-approve-button");
    await expect.element(approveBtn).toBeEnabled();
  });

  it("renders COV-07 Not enforced (UNKNOWN coverage) disclosure when coverage is UNKNOWN", async () => {
    const enforcement = computePlanEnforcementDisplay({
      state: "ACTIVE",
      coreMediated: true,
      coverageStatus: "UNKNOWN",
    });
    await using screen = await render(
      <div>
        <ComposerFooterModeControls
          showInteractionModeToggle
          interactionMode="plan"
          runtimeMode="approval-required"
          runtimeModeOptions={options}
          planEnforcement={enforcement}
          onToggleInteractionMode={vi.fn()}
          onRuntimeModeChange={vi.fn()}
        />
        <ProposedPlanCard
          planMarkdown={"# Unknown Coverage Plan\n- Requires explicit disclosure\n"}
          environmentId={EnvironmentId.make("plan-test-env")}
          cwd="/workspace"
          workspaceRoot="/workspace"
          planEnforcement={enforcement}
        />
      </div>,
      { router: false },
    );

    await expect
      .element(screen.getByTestId("plan-mode-unenforced-badge"))
      .toHaveTextContent("· Not enforced (UNKNOWN coverage)");
    await expect
      .element(screen.getByTestId("proposed-plan-unenforced-badge"))
      .toHaveTextContent("Not enforced (UNKNOWN coverage)");
  });

  it("renders violation alert and disables plan approval when Plan session is INVALIDATED", async () => {
    const enforcement = computePlanEnforcementDisplay({
      state: "INVALIDATED",
      coreMediated: true,
      coverageStatus: "MEDIATED_ONLY",
      violationReason: "PLAN_PROFILE_VIOLATION: src/app.ts changed",
      violatedPaths: ["src/app.ts"],
    });
    const onApprove = vi.fn();
    await using screen = await render(
      <div>
        <ComposerFooterModeControls
          showInteractionModeToggle
          interactionMode="plan"
          runtimeMode="approval-required"
          runtimeModeOptions={options}
          planEnforcement={enforcement}
          onToggleInteractionMode={vi.fn()}
          onRuntimeModeChange={vi.fn()}
        />
        <ProposedPlanCard
          planMarkdown={"# Invalidated Plan\n- Mutated outside plan path\n"}
          environmentId={EnvironmentId.make("plan-test-env")}
          cwd="/workspace"
          workspaceRoot="/workspace"
          planEnforcement={enforcement}
          onApprovePlan={onApprove}
        />
      </div>,
      { router: false },
    );

    await expect
      .element(screen.getByTestId("plan-mode-invalidated-badge"))
      .toHaveTextContent("· Invalidated (violation)");
    const alert = screen.getByTestId("proposed-plan-violation-alert");
    await expect.element(alert).toBeVisible();
    expect(alert.element().textContent).toContain("PLAN_PROFILE_VIOLATION: src/app.ts changed");
    expect(alert.element().textContent).toContain("src/app.ts");
    const approveBtn = screen.getByTestId("proposed-plan-approve-button");
    await expect.element(approveBtn).toBeDisabled();
  });
});
