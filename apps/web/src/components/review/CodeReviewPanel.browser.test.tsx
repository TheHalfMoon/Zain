import {
  ProjectId,
  type CodeReviewFinding,
  type CodeReviewRunRecord,
} from "@thehalfmoon/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { CodeReviewPanel } from "./CodeReviewPanel";
import {
  clearCodeReviewClientStoreForTest,
  refreshProjectCodeReview,
  setCodeReviewSnapshotForTest,
} from "./codeReviewClient";
import { sanitizeFindingHtml, toSafeMonacoHoverMarkdown } from "./sanitizeFindingContent";

const ADVERSARIAL_FINDING_CORPUS = [
  "Dangerous script: <script>window.__zcrXss = 1;</script>",
  `<img src="x" onerror="window.__zcrXss = 2">`,
  `<svg onload="window.__zcrXss = 3"></svg>`,
  `Execute command link: [Run terminal](command:workbench.action.terminal.new)`,
  `JS link: [Click JS](javascript:alert(1))`,
  `Mixed case JS: [Click Mixed](JaVaScRiPt:alert(1))`,
  `Tab obfuscated JS: [Click Tab](java\tscript:alert(1))`,
  `Data link: [Data payload](data:text/html,<script>alert(1)</script>)`,
  `VBS link: [VBS](vbscript:msgbox(1))`,
  `Local link: [Win INI](file:///C:/Windows/win.ini)`,
  `Title file bypass: [Open INI](file:///C:/Windows/win.ini "click")`,
  `Angle file bypass: [Angle INI](<file:///C:/Windows/win.ini> "t")`,
  `Mailto bypass: [Mail](mailto:attacker@evil.example)`,
  `Bare mailto bypass: mailto:attacker@evil.example and <mailto:attacker@evil.example> and attacker@evil.example`,
  `Ref link bypass: [Open Ref][refini]`,
  `[refini]: file:///C:/Windows/win.ini`,
  `Allowed docs: [OWASP Top 10](https://owasp.org/Top10)`,
].join("\n");

function inspectRenderedDomForUnsafeXss(container: HTMLElement): ReadonlyArray<string> {
  const issues: Array<string> = [];
  if (container.querySelector("script, iframe, img, svg, object, embed")) {
    issues.push("forbidden-active-element");
  }
  const elements = container.querySelectorAll("*");
  for (const el of elements) {
    for (const attr of Array.from(el.attributes)) {
      if (attr.name.toLowerCase().startsWith("on")) {
        issues.push(`inline-event-handler:${attr.name}`);
      }
    }
    if (el instanceof HTMLAnchorElement) {
      const href = el.getAttribute("href") ?? "";
      if (!/^https?:\/\//i.test(href)) {
        issues.push(`unsafe-anchor-href:${href}`);
      }
    }
  }
  return issues;
}

function makeTestRun(): CodeReviewRunRecord {
  return {
    runId: "run-zcr-t15",
    projectId: ProjectId.make("proj-zcr"),
    mode: "delegated",
    status: "partial",
    baseOid: "base123",
    headOid: "head456",
    routeId: "local:ollama",
    providerFamily: "ollama",
    modelId: "qwen2.5-coder:14b",
    isLocalRoute: true,
    manifest: {
      schema: "zain.review-manifest/v1",
      snapshotId: "snap-1",
      projectId: ProjectId.make("proj-zcr"),
      baseOid: "base123",
      headOid: "head456",
      entries: [],
      groups: [],
      ruleConfigSha256: "abc",
      secretHits: [],
      totalBytes: 100,
      manifestSha256: "def",
    },
    coverage: {
      selected: 2,
      completed: 1,
      failed: 1,
      waived: 0,
      completedGroupIds: ["g1"],
      failedGroupIds: ["g2"],
    },
    warnings: [],
    coreGrantId: null,
    coreDispatchId: null,
    findingsDigest: "digest-1",
    startedAt: "2026-12-04T00:00:00.000Z" as CodeReviewRunRecord["startedAt"],
    endedAt: "2026-12-04T00:00:02.000Z" as CodeReviewRunRecord["endedAt"],
  };
}

function makeFinding(overrides: Partial<CodeReviewFinding>): CodeReviewFinding {
  return {
    findingId: "finding-1",
    runId: "run-zcr-t15",
    projectId: ProjectId.make("proj-zcr"),
    fingerprint: "fp-1",
    path: "src/auth.ts",
    startLine: 12,
    endLine: 14,
    category: "security",
    severity: "critical",
    confidence: 0.95,
    content: ADVERSARIAL_FINDING_CORPUS,
    existingCode: "const token = rawInput;",
    suggestionCode: "const token = sanitize(rawInput);",
    anchor: {
      blobOid: "blob-1",
      startLine: 12,
      endLine: 14,
      targetLines: ["const token = rawInput;"],
      contextBefore: [],
      contextAfter: [],
    },
    rule: { source: "project", pattern: "src/**" },
    producer: {
      mode: "delegated",
      routeId: "local:ollama",
      modelId: "qwen2.5-coder:14b",
      groupId: "g1",
    },
    state: "OPEN",
    previouslyDismissedId: null,
    createdAt: "2026-12-04T00:00:00.000Z" as CodeReviewFinding["createdAt"],
    ...overrides,
  };
}

describe("CodeReviewPanel & ZCR-T15 sanitization", () => {
  it("renders adversarial finding payloads safely inert and fails on mutation-control bypass", async () => {
    clearCodeReviewClientStoreForTest();
    delete (window as { __zcrXss?: unknown }).__zcrXss;

    const maliciousFinding = makeFinding({ findingId: "finding-xss" });
    setCodeReviewSnapshotForTest({
      projectId: "proj-zcr",
      runs: [makeTestRun()],
      activeRun: makeTestRun(),
      findings: [maliciousFinding],
      loading: false,
      starting: false,
      error: null,
    });

    await using screen = await render(
      <CodeReviewPanel projectId="proj-zcr" workspaceRoot="/workspace" onOpenFile={vi.fn()} />,
      { router: false },
    );

    const bodyEl = screen.getByTestId("review-finding-body").element() as HTMLElement;
    expect(inspectRenderedDomForUnsafeXss(bodyEl)).toEqual([]);
    expect((window as { __zcrXss?: unknown }).__zcrXss).toBeUndefined();

    const safeAnchor = bodyEl.querySelector<HTMLAnchorElement>('a[href="https://owasp.org/Top10"]');
    expect(safeAnchor).not.toBeNull();
    expect(safeAnchor?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(safeAnchor?.getAttribute("target")).toBe("_blank");

    const safeHover = toSafeMonacoHoverMarkdown(maliciousFinding);
    expect(safeHover.isTrusted).toBe(false);
    expect(safeHover.supportHtml).toBe(false);
    expect(safeHover.value).not.toContain("(command:");
    expect(safeHover.value).not.toContain("(javascript:");
    expect(safeHover.value).not.toContain("(file:");
    expect(safeHover.value).not.toContain("(mailto:");
    expect(safeHover.value).not.toContain("(vbscript:");
    expect(safeHover.value).not.toContain("mailto:attacker@evil.example");
    expect(safeHover.value).not.toContain("@evil.example");
    expect(safeHover.value).not.toContain("file:///C:/Windows/win.ini");
    expect(safeHover.value).not.toContain("<script>");
    expect(safeHover.value).toContain("[OWASP Top 10](https://owasp.org/Top10)");

    // ZCR-T15 Mutation Control: bypassing sanitization MUST be detected by the exact DOM check.
    const mutantHost = document.createElement("div");
    mutantHost.innerHTML = sanitizeFindingHtml(ADVERSARIAL_FINDING_CORPUS, {
      __unsafeBypassSanitizerForMutationTest: true,
    });
    const mutantIssues = inspectRenderedDomForUnsafeXss(mutantHost);
    expect(mutantIssues).toContain("forbidden-active-element");
    expect(mutantIssues.some((issue) => issue.startsWith("unsafe-anchor-href:command:"))).toBe(
      true,
    );
    expect(mutantIssues.some((issue) => issue.startsWith("unsafe-anchor-href:javascript:"))).toBe(
      true,
    );
  });

  it("displays run provenance, filters repeat dismissals, opens file at line, and posts dispositions", async () => {
    clearCodeReviewClientStoreForTest();
    const openSpy = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url.includes("/dispose")) {
        const updated = makeFinding({
          findingId: "finding-open",
          state: "DISMISSED",
        });
        return new Response(
          JSON.stringify({
            finding: updated,
            disposition: {
              dispositionId: "disp-1",
              findingId: "finding-open",
              projectId: "proj-zcr",
              fingerprint: "fp-1",
              state: "DISMISSED",
              reason: "false_positive",
              note: "Validated safe",
              actor: { kind: "user" },
              createdAt: "2026-12-04T00:01:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ runs: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      setCodeReviewSnapshotForTest({
        projectId: "proj-zcr",
        runs: [makeTestRun()],
        activeRun: makeTestRun(),
        findings: [
          makeFinding({
            findingId: "finding-open",
            content: "Check null dereference.",
            startLine: 25,
            endLine: 26,
          }),
          makeFinding({
            findingId: "finding-repeat",
            severity: "low",
            category: "style",
            content: "Previously suppressed style note.",
            previouslyDismissedId: "disp-prior-1",
          }),
        ],
        loading: false,
      });

      await using screen = await render(
        <CodeReviewPanel projectId="proj-zcr" workspaceRoot="/workspace" onOpenFile={openSpy} />,
        { router: false },
      );

      await expect.element(screen.getByTestId("code-review-run-summary")).toBeVisible();
      expect(screen.getByTestId("code-review-run-summary").element().textContent).toContain(
        "coverage: 1/2 groups (1 failed)",
      );
      expect(
        screen.container.querySelector('[data-testid="review-finding-card-finding-repeat"]'),
      ).toBeNull();

      await userEvent.click(screen.getByLabelText("Hide repeat dismissed"));
      await expect
        .element(screen.getByTestId("previously-dismissed-badge-finding-repeat"))
        .toBeVisible();

      const openButtons = screen.getByRole("button", { name: "Open" }).all();
      await userEvent.click(openButtons[0]!);
      expect(openSpy).toHaveBeenCalledWith("src/auth.ts", 25);

      const dismissButtons = screen.getByRole("button", { name: "Dismiss" }).all();
      await userEvent.click(dismissButtons[0]!);
      await userEvent.fill(screen.getByLabelText("Dismiss note"), "Validated safe");
      await userEvent.click(screen.getByRole("button", { name: "Confirm Dismiss" }));

      await vi.waitFor(() =>
        expect(
          fetchSpy.mock.calls.some(([req]) => {
            const url = req instanceof Request ? req.url : String(req);
            return url.includes("/api/review/findings/finding-open/dispose");
          }),
        ).toBe(true),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("isolates code review snapshots across projects and discards out-of-order async responses", async () => {
    clearCodeReviewClientStoreForTest();
    let resolveSlowProjA!: (response: Response) => void;
    const slowProjAPromise = new Promise<Response>((resolve) => {
      resolveSlowProjA = resolve;
    });

    const runA = { ...makeTestRun(), runId: "run-proj-a", projectId: ProjectId.make("proj-A") };
    const findingA = makeFinding({
      findingId: "finding-proj-a-secret",
      runId: "run-proj-a",
      projectId: ProjectId.make("proj-A"),
      content: "PROJ_A_CONFIDENTIAL_FINDING",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (url.includes("projectId=proj-A")) {
        return await slowProjAPromise;
      }
      if (url.includes("/api/review/runs/run-proj-a")) {
        return new Response(JSON.stringify({ run: runA, findings: [findingA], dispositions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ runs: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      setCodeReviewSnapshotForTest({
        projectId: "proj-A",
        runs: [runA],
        activeRun: runA,
        findings: [findingA],
      });

      const slowRefresh = refreshProjectCodeReview("proj-A");
      const switchToB = refreshProjectCodeReview("proj-B");

      await using screen = await render(
        <CodeReviewPanel projectId="proj-B" workspaceRoot="/workspace-b" onOpenFile={vi.fn()} />,
        { router: false },
      );

      await switchToB;
      expect(screen.container.textContent).not.toContain("PROJ_A_CONFIDENTIAL_FINDING");

      resolveSlowProjA(
        new Response(JSON.stringify({ runs: [runA] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await slowRefresh;
      expect(screen.container.textContent).not.toContain("PROJ_A_CONFIDENTIAL_FINDING");
    } finally {
      fetchSpy.mockRestore();
      clearCodeReviewClientStoreForTest();
    }
  });

  it("fetches new project automatically via useProjectCodeReview even while prior project fetch is in flight", async () => {
    clearCodeReviewClientStoreForTest();
    let resolveProjA!: (resp: Response) => void;
    let fetchedProjB = false;
    const runB: CodeReviewRunRecord = {
      ...makeTestRun(),
      runId: "run-b-hook",
      projectId: ProjectId.make("proj-B"),
      status: "complete",
    };
    const findingB = makeFinding({
      findingId: "finding-b-hook",
      runId: "run-b-hook",
      content: "PROJ_B_FRESH_FINDING",
    });
    const seenUrls: Array<string> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      seenUrls.push(url);
      if (url.includes("projectId=proj-A")) {
        return new Promise<Response>((resolve) => {
          resolveProjA = resolve;
        });
      }
      if (url.includes("projectId=proj-B") && url.includes("/api/review/runs?")) {
        fetchedProjB = true;
        return new Response(JSON.stringify({ runs: [runB] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/api/review/runs/run-b-hook")) {
        return new Response(JSON.stringify({ run: runB, findings: [findingB], dispositions: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ runs: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    try {
      await using screen = await render(
        <CodeReviewPanel projectId="proj-A" workspaceRoot="/workspace-a" onOpenFile={vi.fn()} />,
        { router: false },
      );
      await vi.waitFor(() => {
        expect(typeof resolveProjA).toBe("function");
      });
      await screen.rerender(
        <CodeReviewPanel projectId="proj-B" workspaceRoot="/workspace-b" onOpenFile={vi.fn()} />,
      );
      await vi.waitFor(() => {
        expect(seenUrls.some((u) => u.includes("projectId=proj-B"))).toBe(true);
        if (!fetchedProjB) {
          throw new Error(`Expected fetchedProjB=true, seenUrls=${JSON.stringify(seenUrls)}`);
        }
        expect(screen.container.textContent).toContain("PROJ_B_FRESH_FINDING");
      });
      resolveProjA(
        new Response(JSON.stringify({ runs: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      expect(screen.container.textContent).toContain("PROJ_B_FRESH_FINDING");
    } finally {
      fetchSpy.mockRestore();
      clearCodeReviewClientStoreForTest();
    }
  });
});
