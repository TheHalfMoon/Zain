import {
  APPROVAL_CLAIM_TEMPLATES,
  R1_REQUIRED_PEM_CELL_IDS,
  generateR1BoundedClaimsStatement,
  type CoreInboxSnapshot,
  type PemQualificationCell,
} from "@thehalfmoon/contracts";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import "../../index.css";

const routerMocks = vi.hoisted(() => ({
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original()),
  useNavigate: () => routerMocks.navigate,
}));

import {
  pushUnverifiedWsOutcomeForTest,
  resetCoreInboxStoreForTest,
  seedCoreInboxStoreForTest,
} from "./coreInboxStore";
import { CoreInboxPage } from "./CoreInboxPage";
import { TrustIndicatorPill } from "./TrustIndicatorPill";

function acquireInboxTestEnv(): Disposable {
  return {
    [Symbol.dispose]() {
      resetCoreInboxStoreForTest();
      routerMocks.navigate.mockClear();
      if ("desktopBridge" in window) {
        Reflect.deleteProperty(window, "desktopBridge");
      }
    },
  };
}

const HASH_1 = "a".repeat(64);
const HASH_2 = "b".repeat(64);
const HASH_3 = "c".repeat(64);

function makeInboxSnapshot(overrides: Partial<CoreInboxSnapshot> = {}): CoreInboxSnapshot {
  return {
    generatedAtMs: 1_733_220_005_000,
    trustIndicator: {
      coreMode: "ENFORCE",
      observeCompiledIn: false,
      bannerRequired: false,
      enrolled: true,
      activeLevel: "A2",
      claimTemplate: APPROVAL_CLAIM_TEMPLATES.A2,
      mediationSummary:
        "Mediated effects decided by Core; shells and CLI agents have UNKNOWN coverage and are never silently trusted.",
      ledgerIntegrity: {
        valid: true,
        eventCount: 7,
        headSeq: 7,
        headHash: HASH_1,
        anchorStatus: "ANCHORED_PARTIAL",
        anchoredThroughSeq: 5,
        anchoredHeadHash: HASH_2,
        anchoredAtMs: 1_733_220_000_000,
        anchoredTag: "zain-ledger-anchor/seq-5",
        unanchoredStartSeq: 6,
        unanchoredEndSeq: 7,
        unanchoredEventCount: 2,
        unanchoredChainTamperDetectable: false,
        integrityNotice:
          "Anchored through seq 5 (zain-ledger-anchor/seq-5). Unanchored interval seq 6..7 (2 events) is protected only by the local chain.",
        invalidAnchorTags: [],
      },
    },
    pendingApprovals: [
      {
        proposalId: "nonallow-4",
        logicalOperationId: "op-4",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "shell.exec",
        exactTarget: "git push origin main",
        principalId: "acp:claude:1",
        replayClass: "NEVER",
        fencingEpoch: 2,
        ledgerSeq: 4,
        ledgerHash: HASH_1,
      },
    ],
    unknownOutcomes: [
      {
        dispatchId: "disp-5",
        grantId: "grant-5",
        logicalOperationId: "op-5",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "shell.exec",
        exactTarget: "npm publish --dry-run",
        executionIdentity: "runner-1",
        replayClass: "NEVER",
        fencingEpoch: 2,
        outcomeState: "UNKNOWN",
        contentObservation: "Captured stdout before disconnect",
        ledgerSeq: 5,
        ledgerHash: HASH_2,
      },
    ],
    expiredItems: [
      {
        itemId: "nonallow-1",
        itemKind: "proposal",
        projectId: "proj-1",
        effectClass: "fs.write",
        exactTarget: "old-draft.md",
        expiredAtMs: 1_733_219_900_000,
        ledgerSeq: 1,
        ledgerHash: HASH_3,
      },
    ],
    recentOutcomes: [
      {
        recordId: "disp-3",
        recordKind: "dispatch",
        projectId: "proj-1",
        missionId: "mission-1",
        effectClass: "fs.write",
        exactTarget: "README.md",
        status: "COMPLETED",
        replayClass: "IDEMPOTENT",
        ledgerSeq: 3,
        ledgerHash: HASH_3,
      },
    ],
    ...overrides,
  };
}

describe("CoreInboxPage & TrustIndicatorPill browser (`INBOX-01`, `A11Y-04`)", () => {
  it("supports complete keyboard-only operation across Trust Indicator, Inbox tabs, Unknown outcomes, and Approval ceremony (`A11Y-04`)", async () => {
    using _env = acquireInboxTestEnv();
    const ceremonyMock = vi.fn(async () => ({
      cancelled: false,
      status: {
        op: "resolve",
        enrolled: true,
        activeLevel: "A2" as const,
        claimTemplate: "Approved using Zain isolated approval window (WebAuthn localhost).",
        credentials: [],
        decision: "ALLOW",
        grantId: "grant-ceremony-4",
      },
    }));

    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: { openCoreApprovalCeremony: ceremonyMock },
    });

    seedCoreInboxStoreForTest(makeInboxSnapshot(), { fetchEnabled: false });

    await using screen = await render(
      <StrictMode>
        <div>
          <TrustIndicatorPill />
          <CoreInboxPage />
        </div>
      </StrictMode>,
      { router: "/" },
    );

    // 1. Landmark semantics & initial Trust Indicator summary.
    const main = screen.getByRole("main", { name: "Security Inbox" });
    await expect.element(main).toBeVisible();

    const trigger = screen.getByTestId("trust-indicator-trigger");
    await userEvent.tab();
    await expect.element(trigger).toHaveFocus();
    await expect.element(trigger).toMatchTextContent(/ENFORCE · A2/);

    // 2. Keyboard Enter opens Trust Indicator popover with claim & LED-03 anchor range.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Trusted Core Posture")).toBeVisible();
    await expect
      .element(page.getByText(/Anchored 1\.\.5 · Unanchored 6\.\.7/).first())
      .toBeVisible();
    await expect.element(page.getByText(APPROVAL_CLAIM_TEMPLATES.A2).first()).toBeVisible();

    // 3. Keyboard Escape closes popover and returns focus to trigger.
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();

    // 4. Tab through Verify Ledger into tablist and switch tabs using ArrowRight/End/Home ONLY.
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Verify Ledger" })).toHaveFocus();

    await userEvent.tab();
    const actionableTab = screen.getByRole("tab", { name: /Actionable/ });
    await expect.element(actionableTab).toHaveFocus();
    await expect.element(actionableTab).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{ArrowRight}");
    const approvalsTab = screen.getByRole("tab", { name: /Pending Approvals/ });
    await expect.element(approvalsTab).toHaveFocus();
    await expect.element(approvalsTab).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard("{ArrowRight}");
    const unknownTab = screen.getByRole("tab", { name: /Unknown Outcomes/ });
    await expect.element(unknownTab).toHaveFocus();
    await expect.element(unknownTab).toHaveAttribute("aria-selected", "true");
    await expect
      .element(
        screen.getByText(
          /Replay class NEVER: side effect may already have occurred; never auto-retried/,
        ),
      )
      .toBeVisible();

    await userEvent.keyboard("{End}");
    const historyTab = screen.getByRole("tab", { name: /Expiries & Ledger History/ });
    await expect.element(historyTab).toHaveFocus();
    await expect.element(historyTab).toHaveAttribute("aria-selected", "true");
    await expect.element(screen.getByText("README.md")).toBeVisible();

    await userEvent.keyboard("{Home}");
    await expect.element(actionableTab).toHaveFocus();
    await expect.element(actionableTab).toHaveAttribute("aria-selected", "true");

    // 5. Keyboard Tab into panel -> Deny -> Approve (Once) and activate via Enter.
    await userEvent.tab();
    await expect.element(screen.getByRole("tabpanel")).toHaveFocus();
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Deny" })).toHaveFocus();
    await userEvent.tab();
    const approveButton = screen.getByRole("button", { name: "Approve (Once)" });
    await expect.element(approveButton).toHaveFocus();

    await userEvent.keyboard("{Enter}");
    await expect.poll(() => ceremonyMock.mock.calls.length).toBe(1);
    expect(ceremonyMock).toHaveBeenCalledWith({
      opKind: "approve",
      projectId: "proj-1",
      proposalId: "nonallow-4",
      logicalOperationId: "op-4",
      decision: "ALLOW",
      scope: "once",
    });
    await expect
      .element(screen.getByTestId("inbox-live-status"))
      .toHaveTextContent("Approved Core proposal nonallow-4.");
  });

  it("renders alert banners for OBSERVE, downgrade, recovery, and divergence, surfaces Trust Indicator popover alerts, disables unresolved web-only buttons, and shows visible ceremony errors (`INBOX-01`)", async () => {
    using _env = acquireInboxTestEnv();
    const base = makeInboxSnapshot();
    const alertedSnapshot = makeInboxSnapshot({
      trustIndicator: {
        ...base.trustIndicator,
        coreMode: "OBSERVE",
        observeCompiledIn: true,
        bannerRequired: true,
        downgradedFrom: "A1",
        activeLevel: "A3",
        recoveryBannerUntilMs: 1_733_223_600_000,
        ledgerIntegrity: {
          ...base.trustIndicator.ledgerIntegrity,
          valid: false,
          anchorStatus: "DIVERGED_PREFIX_REWRITTEN",
          integrityNotice: "Anchored prefix diverged at seq 5.",
        },
      },
    });

    seedCoreInboxStoreForTest(alertedSnapshot, {
      fetchEnabled: false,
      allowUnverifiedWsOutcomes: false,
    });
    pushUnverifiedWsOutcomeForTest({
      recordId: "ws-forged-dom-99",
      projectId: "proj-1",
      missionId: "mission-1",
      effectClass: "shell.exec",
      exactTarget: "ws-fabricated-target.sh",
      status: "COMPLETED",
      replayClass: "NEVER",
      ledgerSeq: 99,
      ledgerHash: HASH_1,
      source: "ws_unverified",
    });

    await using screen = await render(
      <StrictMode>
        <div>
          <TrustIndicatorPill />
          <CoreInboxPage initialTab="history" />
        </div>
      </StrictMode>,
      { router: "/" },
    );

    const alerts = screen.getByRole("alert");
    await expect.element(alerts.nth(0)).toMatchTextContent(/OBSERVE MODE ACTIVE/);
    await expect.element(alerts.nth(1)).toMatchTextContent(/Recovery code reset active/);
    await expect.element(alerts.nth(2)).toMatchTextContent(/downgraded from A1 to A3/);
    await expect.element(alerts.nth(3)).toMatchTextContent(/DIVERGED_PREFIX_REWRITTEN/);

    // Verify TrustIndicatorPill popover exposes downgrade & recovery banners as well.
    await userEvent.tab();
    await expect.element(screen.getByTestId("trust-indicator-trigger")).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect
      .element(page.getByText(/Approval level downgraded from A1 to A3/).first())
      .toBeVisible();
    await expect.element(page.getByText(/Recovery code reset active/).first()).toBeVisible();
    await userEvent.keyboard("{Escape}");

    // INBOX-01: Fabricated WebSocket outcome must NOT appear in rendered DOM.
    await expect.element(screen.getByText("README.md")).toBeVisible();
    expect(screen.getByText("ws-fabricated-target.sh").query()).toBeNull();

    // Negative mutation control: disabling Core-only guard immediately surfaces the forged WS item.
    seedCoreInboxStoreForTest(alertedSnapshot, {
      fetchEnabled: false,
      allowUnverifiedWsOutcomes: true,
    });
    await expect.element(screen.getByText("ws-fabricated-target.sh")).toBeVisible();
  });

  it("disables Inbox resolution buttons when Desktop ceremony is unavailable and renders a visible role=alert banner when a ceremony is cancelled (`[P1] 3`, `[P2] 4`)", async () => {
    using _env = acquireInboxTestEnv();
    seedCoreInboxStoreForTest(makeInboxSnapshot(), { fetchEnabled: false });

    await using screen = await render(
      <StrictMode>
        <CoreInboxPage initialTab="approvals" />
      </StrictMode>,
      { router: "/" },
    );

    // Without desktopBridge, Approve/Deny are disabled with honest guidance.
    await expect.element(screen.getByRole("button", { name: "Approve (Once)" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    await expect
      .element(
        screen.getByText(
          /Open Zain Desktop to resolve proposals through the isolated Core approval ceremony/,
        ),
      )
      .toBeVisible();

    // With desktopBridge present and cancelled ceremony, visible role="alert" error banner appears and can be dismissed.
    Object.defineProperty(window, "desktopBridge", {
      configurable: true,
      value: {
        openCoreApprovalCeremony: vi.fn(async () => ({ cancelled: true })),
      },
    });
    await screen.rerender(
      <StrictMode>
        <CoreInboxPage initialTab="approvals" />
      </StrictMode>,
    );

    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Deny" })).toHaveFocus();
    await userEvent.tab();
    await expect.element(screen.getByRole("button", { name: "Approve (Once)" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    const errorBanner = screen.getByTestId("inbox-resolve-error");
    await expect.element(errorBanner).toBeVisible();
    await expect
      .element(errorBanner)
      .toMatchTextContent(/Trusted Core approval ceremony was cancelled/);

    await screen.getByRole("button", { name: "Dismiss" }).click();
    expect(screen.getByTestId("inbox-resolve-error").query()).toBeNull();
  });

  it("X-01 CLM-01/CLM-02: renders generated R1 bounded-claims statement, reflects active approval level changes, and withholds failing PEM cells in UI DOM", async () => {
    using _env = acquireInboxTestEnv();
    const cells: Array<PemQualificationCell> = R1_REQUIRED_PEM_CELL_IDS.map((cellId) => ({
      cellId,
      provider: cellId.startsWith("PEM-CDX")
        ? "codex"
        : cellId.startsWith("PEM-ACP")
          ? "acp"
          : "claude",
      operationLabel:
        cellId === "PEM-CLA-02"
          ? "Claude Bash launch (PreToolUse)"
          : `Qualified operation ${cellId}`,
      status: cellId === "PEM-CLA-02" ? "FAIL" : "PASS",
      evidenceRef: "apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts",
    }));

    const a2DegradedClaims = generateR1BoundedClaimsStatement({
      coreMode: "ENFORCE",
      enrolled: true,
      activeLevel: "A2",
      cells,
      subsystems: {
        outcomesQualified: true,
        coverageQualified: true,
        ledgerQualified: true,
        browserBlockedInR1: true,
        reviewQualified: true,
      },
    });

    const baseSnapshot = makeInboxSnapshot();
    const snapshotA2: CoreInboxSnapshot = {
      ...baseSnapshot,
      trustIndicator: {
        ...baseSnapshot.trustIndicator,
        activeLevel: "A2",
        claimTemplate: APPROVAL_CLAIM_TEMPLATES.A2,
        boundedClaims: a2DegradedClaims,
      },
    };
    seedCoreInboxStoreForTest(snapshotA2, { fetchEnabled: false });

    await using screen = await render(
      <StrictMode>
        <div>
          <TrustIndicatorPill />
          <CoreInboxPage />
        </div>
      </StrictMode>,
      { router: "/" },
    );

    // CLM-01: failing PEM-CLA-02 must NOT be in Decisions clause 1, MUST appear in Not claimed list.
    await expect.element(screen.getByTestId("r1-claims-approval-level")).toHaveTextContent("A2");
    await expect
      .element(screen.getByTestId("r1-claims-cell-counts"))
      .toHaveTextContent("17 qualified · 1 withheld");
    const decisionsClause = screen.getByTestId("r1-claim-clause-decisions");
    await expect
      .element(decisionsClause)
      .not.toMatchTextContent(/Claude Bash launch \(PreToolUse\)/);
    await expect
      .element(screen.getByTestId("r1-not-claimed-list"))
      .toMatchTextContent(/PEM-CLA-02.*Claude Bash launch \(PreToolUse\)/);

    const literalRegex = (text: string) => new RegExp(text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));

    // CLM-02: A2 exact template displayed in Inbox Approvals clause and TrustIndicatorPill popover.
    const approvalsClause = screen.getByTestId("r1-claim-clause-approvals");
    await expect
      .element(approvalsClause)
      .toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A2));
    await expect
      .element(approvalsClause)
      .not.toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A1));

    await userEvent.click(screen.getByTestId("trust-indicator-trigger"));
    await expect
      .element(page.getByTestId("trust-indicator-bounded-claims-summary"))
      .toMatchTextContent(/17\/18 PEM cells qualified \(1 withheld\) · Level A2/);
    await expect
      .element(page.getByTestId("trust-indicator-not-claimed"))
      .toMatchTextContent(
        /protection from a compromised desktop main, Server or same-user malware/,
      );

    // Switch live active level to A3 with 17 passing and 1 EXCLUDED cell -> excluded cell also withheld in counts & popover!
    const excludedCells = cells.map((cell) =>
      cell.cellId === "PEM-CLA-02" ? { ...cell, status: "EXCLUDED" as const } : cell,
    );
    const a3ExcludedClaims = generateR1BoundedClaimsStatement({
      coreMode: "ENFORCE",
      enrolled: true,
      activeLevel: "A3",
      cells: excludedCells,
      subsystems: {
        outcomesQualified: true,
        coverageQualified: true,
        ledgerQualified: true,
        browserBlockedInR1: true,
        reviewQualified: true,
      },
    });
    seedCoreInboxStoreForTest(
      {
        ...baseSnapshot,
        trustIndicator: {
          ...baseSnapshot.trustIndicator,
          activeLevel: "A3",
          claimTemplate: APPROVAL_CLAIM_TEMPLATES.A3,
          boundedClaims: a3ExcludedClaims,
        },
      },
      { fetchEnabled: false },
    );

    await expect.element(screen.getByTestId("r1-claims-approval-level")).toHaveTextContent("A3");
    await expect
      .element(screen.getByTestId("r1-claims-cell-counts"))
      .toHaveTextContent("17 qualified · 1 withheld");
    await expect
      .element(approvalsClause)
      .toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A3));
    await expect
      .element(approvalsClause)
      .not.toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A1));
    await expect
      .element(page.getByTestId("trust-indicator-bounded-claims"))
      .toMatchTextContent(/Withheld: PEM-CLA-02/);

    // Switch to all 18 cells passing -> 18 qualified · 0 withheld and Clause 1 includes Claude Bash launch.
    const allPassCells = cells.map((cell) => ({ ...cell, status: "PASS" as const }));
    const a3PassClaims = generateR1BoundedClaimsStatement({
      coreMode: "ENFORCE",
      enrolled: true,
      activeLevel: "A3",
      cells: allPassCells,
      subsystems: {
        outcomesQualified: true,
        coverageQualified: true,
        ledgerQualified: true,
        browserBlockedInR1: true,
        reviewQualified: true,
      },
    });
    seedCoreInboxStoreForTest(
      {
        ...baseSnapshot,
        trustIndicator: {
          ...baseSnapshot.trustIndicator,
          activeLevel: "A3",
          claimTemplate: APPROVAL_CLAIM_TEMPLATES.A3,
          boundedClaims: a3PassClaims,
        },
      },
      { fetchEnabled: false },
    );

    await expect.element(screen.getByTestId("r1-claims-approval-level")).toHaveTextContent("A3");
    await expect
      .element(screen.getByTestId("r1-claims-cell-counts"))
      .toHaveTextContent("18 qualified · 0 withheld");
    await expect.element(decisionsClause).toMatchTextContent(/Claude Bash launch \(PreToolUse\)/);
    await expect
      .element(approvalsClause)
      .toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A3));
    await expect
      .element(approvalsClause)
      .not.toMatchTextContent(literalRegex(APPROVAL_CLAIM_TEMPLATES.A1));
    await expect
      .element(page.getByTestId("trust-indicator-bounded-claims-summary"))
      .toMatchTextContent(/18\/18 PEM cells qualified · Level A3/);
  });
});
