# R1 Bounded-Claims Statement: Zain Trusted Starter (Generated)

> Generated deterministically from `R1_QUALIFICATION_MANIFEST` and `@thehalfmoon/contracts` (`21 §3`, `17 §4.5`, `18 §4`).
> Do not hand-edit. Run `corepack pnpm run r1:claims:sync` to regenerate and `corepack pnpm run r1:claims:check` to verify.

## 1. Qualified R1 Provider × Operation Surface (`18 §4`)

| Cell ID      | Provider | Status     | Qualified Operation                                                | Evidence Reference                                          |
| ------------ | -------- | ---------- | ------------------------------------------------------------------ | ----------------------------------------------------------- |
| `PEM-CLA-01` | claude   | `PASS`     | Claude file read and edit (PreToolUse)                             | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CLA-02` | claude   | `PASS`     | Claude Bash launch (PreToolUse)                                    | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CLA-03` | claude   | `PASS`     | Claude WebFetch/WebSearch (PreToolUse)                             | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CLA-04` | claude   | `PASS`     | Claude Zain MCP tool calls (PreToolUse)                            | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CLA-05` | claude   | `PASS`     | Claude subagent inherited tool checks (PreToolUse)                 | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-01` | codex    | `PASS`     | Codex command execution approval (untrusted policy)                | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-02` | codex    | `PASS`     | Codex file change / patch approval                                 | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-03` | codex    | `PASS`     | Codex permission escalation approval                               | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-04` | codex    | `PASS`     | Codex repeated command re-approval without cache                   | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-05` | codex    | `PASS`     | Codex approval response normalization (no session allowance)       | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-CDX-06` | codex    | `PASS`     | Codex isolated CODEX_HOME and MCP config                           | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-ACP-01` | acp      | `PASS`     | ACP fs/* client methods via Core                                   | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-ACP-02` | acp      | `PASS`     | ACP terminal/create launch via Core                                | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-ACP-03` | acp      | `PASS`     | ACP session/request_permission without client cache                | `apps/server/src/security/Wave2B2c2S2TaggingAndB13.test.ts` |
| `PEM-GEN-01` | claude   | `PASS`     | Core grant revocation stops execution and restarts cached sessions | `apps/server/src/security/Wave2C4GrantLifecycle.test.ts`    |
| `PEM-GEN-02` | codex    | `PASS`     | Core grant expiry enforced on dispatch                             | `apps/server/src/security/Wave2C4GrantLifecycle.test.ts`    |
| `PEM-GEN-03` | acp      | `PASS`     | Core restart fencing epoch invalidates prior grants                | `apps/server/src/security/Wave2C4GrantLifecycle.test.ts`    |
| `PEM-GEN-04` | claude   | `PASS`     | One-time (once) grant consumed after single dispatch               | `apps/server/src/security/Wave2C4GrantLifecycle.test.ts`    |
| `EXCLUDED`   | opencode | `EXCLUDED` | All operations (untrusted worker until C-24 in R2)                 | `18 §4`                                                     |
| `EXCLUDED`   | pi       | `EXCLUDED` | All operations (untrusted worker until C-24 in R2)                 | `18 §4`                                                     |

## 2. Subsystem Qualification Evidence (`21 §3` Clauses 4–8)

| Clause             | Subsystem                          | Qualified | Evidence Reference                                                 |
| ------------------ | ---------------------------------- | --------- | ------------------------------------------------------------------ |
| Outcomes (17 §1)   | Reconciliation contracts           | `true`    | `apps/server/src/security/Wave2C4RecoveryHarness.test.ts`          |
| Coverage (17 §2)   | Shell/descendant UNKNOWN tracking  | `true`    | `apps/server/src/security/Wave2C1PolicyAndCoverage.test.ts`        |
| Ledger (17 §5)     | Hash chain & external anchors      | `true`    | `apps/server/src/security/Wave2C3InboxAndLedgerAnchor.test.ts`     |
| Browser (R1)       | Agent browser access blocked       | `true`    | `apps/server/src/security/Wave2B2c1ContainmentAndGuards.test.ts`   |
| Review (K-04/K-08) | Snapshot-isolated delegated review | `true`    | `apps/server/src/review/Wave2C6CodeReviewCoreAndDelegated.test.ts` |

## 3. Canonical Bounded-Claims Statements by Active Approval Level (`17 §4.5` & `21 §3`)

### Approval Level `A1`

- **17 §4.5 Approval Claim:** "Approved with your device authenticator in a window drawn by Zain Core; the text you saw is bound to the approval."
- **17 §4.5 Not Claimed:** protection from a compromised Zain Server (which launches Core) or same-user malware
- **Short Summary:** `R1 Trusted Starter · 18/18 PEM cells qualified · Level A1`

```text
Zain Trusted Starter (Windows x64). What Zain claims:
1. Decisions (18 §4): Zain Core decides, before execution: Claude file read and edit (PreToolUse); Claude Bash launch (PreToolUse); Claude WebFetch/WebSearch (PreToolUse); Claude Zain MCP tool calls (PreToolUse); Claude subagent inherited tool checks (PreToolUse); Codex command execution approval (untrusted policy); Codex file change / patch approval; Codex permission escalation approval; Codex repeated command re-approval without cache; Codex approval response normalization (no session allowance); Codex isolated CODEX_HOME and MCP config; ACP fs/* client methods via Core; ACP terminal/create launch via Core; ACP session/request_permission without client cache. Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.
2. Grants (C-28): approvals and grants are scoped, expire, and stop working after revocation or a Core restart epoch.
3. Approvals (17 §4.5): Approved with your device authenticator in a window drawn by Zain Core; the text you saw is bound to the approval. [Active level: A1]
4. Outcomes (17 §1): interrupted operations are recorded as UNKNOWN unless an operation-specific receipt proves APPLIED or NOT_APPLIED (17 §1); Zain does not retry them automatically.
5. Coverage (17 §2): when an agent runs a shell, interpreter or test runner, Zain cannot observe what that process does; this is shown as UNKNOWN. R1 makes no mission completion decision.
6. Ledger (17 §5): tamper-evident against corruption; anchored history verifiable against signed anchors; the unanchored recent interval is shown and is not protected against a same-user attacker.
7. Browser (R1 boundary): agents cannot drive the browser in this release.
8. Review (K-04/K-08): delegated review on qualified routes reads only the approved snapshot; it is advisory, not acceptance authority.
Not claimed:
- protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.
- Approval level A1 boundary: protection from a compromised Zain Server (which launches Core) or same-user malware.
```

### Approval Level `A2`

- **17 §4.5 Approval Claim:** "Approved with your device authenticator in an isolated Zain window; the desktop process is trusted for what you saw."
- **17 §4.5 Not Claimed:** protection from a compromised desktop main, Server or same-user malware
- **Short Summary:** `R1 Trusted Starter · 18/18 PEM cells qualified · Level A2`

```text
Zain Trusted Starter (Windows x64). What Zain claims:
1. Decisions (18 §4): Zain Core decides, before execution: Claude file read and edit (PreToolUse); Claude Bash launch (PreToolUse); Claude WebFetch/WebSearch (PreToolUse); Claude Zain MCP tool calls (PreToolUse); Claude subagent inherited tool checks (PreToolUse); Codex command execution approval (untrusted policy); Codex file change / patch approval; Codex permission escalation approval; Codex repeated command re-approval without cache; Codex approval response normalization (no session allowance); Codex isolated CODEX_HOME and MCP config; ACP fs/* client methods via Core; ACP terminal/create launch via Core; ACP session/request_permission without client cache. Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.
2. Grants (C-28): approvals and grants are scoped, expire, and stop working after revocation or a Core restart epoch.
3. Approvals (17 §4.5): Approved with your device authenticator in an isolated Zain window; the desktop process is trusted for what you saw. [Active level: A2]
4. Outcomes (17 §1): interrupted operations are recorded as UNKNOWN unless an operation-specific receipt proves APPLIED or NOT_APPLIED (17 §1); Zain does not retry them automatically.
5. Coverage (17 §2): when an agent runs a shell, interpreter or test runner, Zain cannot observe what that process does; this is shown as UNKNOWN. R1 makes no mission completion decision.
6. Ledger (17 §5): tamper-evident against corruption; anchored history verifiable against signed anchors; the unanchored recent interval is shown and is not protected against a same-user attacker.
7. Browser (R1 boundary): agents cannot drive the browser in this release.
8. Review (K-04/K-08): delegated review on qualified routes reads only the approved snapshot; it is advisory, not acceptance authority.
Not claimed:
- protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.
- Approval level A2 boundary: protection from a compromised desktop main, Server or same-user malware.
```

### Approval Level `A3`

- **17 §4.5 Approval Claim:** "Approved with a one-time code. No device-bound user presence; codes can be phished."
- **17 §4.5 Not Claimed:** user presence, device binding, display integrity beyond A2
- **Short Summary:** `R1 Trusted Starter · 18/18 PEM cells qualified · Level A3`

```text
Zain Trusted Starter (Windows x64). What Zain claims:
1. Decisions (18 §4): Zain Core decides, before execution: Claude file read and edit (PreToolUse); Claude Bash launch (PreToolUse); Claude WebFetch/WebSearch (PreToolUse); Claude Zain MCP tool calls (PreToolUse); Claude subagent inherited tool checks (PreToolUse); Codex command execution approval (untrusted policy); Codex file change / patch approval; Codex permission escalation approval; Codex repeated command re-approval without cache; Codex approval response normalization (no session allowance); Codex isolated CODEX_HOME and MCP config; ACP fs/* client methods via Core; ACP terminal/create launch via Core; ACP session/request_permission without client cache. Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.
2. Grants (C-28): approvals and grants are scoped, expire, and stop working after revocation or a Core restart epoch.
3. Approvals (17 §4.5): Approved with a one-time code. No device-bound user presence; codes can be phished. [Active level: A3]
4. Outcomes (17 §1): interrupted operations are recorded as UNKNOWN unless an operation-specific receipt proves APPLIED or NOT_APPLIED (17 §1); Zain does not retry them automatically.
5. Coverage (17 §2): when an agent runs a shell, interpreter or test runner, Zain cannot observe what that process does; this is shown as UNKNOWN. R1 makes no mission completion decision.
6. Ledger (17 §5): tamper-evident against corruption; anchored history verifiable against signed anchors; the unanchored recent interval is shown and is not protected against a same-user attacker.
7. Browser (R1 boundary): agents cannot drive the browser in this release.
8. Review (K-04/K-08): delegated review on qualified routes reads only the approved snapshot; it is advisory, not acceptance authority.
Not claimed:
- protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.
- Approval level A3 boundary: user presence, device binding, display integrity beyond A2.
```

### Approval Level `UNENROLLED`

- **17 §4.5 Approval Claim:** "Unenrolled fallback mode (Server-trusted development compatibility only; enroll WebAuthn for hardware-bound approvals)."
- **17 §4.5 Not Claimed:** hardware-bound user presence, display integrity, or tamper-resistant approval binding
- **Short Summary:** `R1 Trusted Starter · 18/18 PEM cells qualified · Level UNENROLLED`

```text
Zain Trusted Starter (Windows x64). What Zain claims:
1. Decisions (18 §4): Zain Core decides, before execution: Claude file read and edit (PreToolUse); Claude Bash launch (PreToolUse); Claude WebFetch/WebSearch (PreToolUse); Claude Zain MCP tool calls (PreToolUse); Claude subagent inherited tool checks (PreToolUse); Codex command execution approval (untrusted policy); Codex file change / patch approval; Codex permission escalation approval; Codex repeated command re-approval without cache; Codex approval response normalization (no session allowance); Codex isolated CODEX_HOME and MCP config; ACP fs/* client methods via Core; ACP terminal/create launch via Core; ACP session/request_permission without client cache. Operations listed as not decided (for example Codex known-safe reads, provider server-side tools, anything run inside a shell) are shown as UNMEDIATED. OpenCode, Pi and CLI agents in terminals are untrusted workers.
2. Grants (C-28): approvals and grants are scoped, expire, and stop working after revocation or a Core restart epoch.
3. Approvals (17 §4.5): Unenrolled fallback mode (Server-trusted development compatibility only; enroll WebAuthn for hardware-bound approvals). [Active level: UNENROLLED]
4. Outcomes (17 §1): interrupted operations are recorded as UNKNOWN unless an operation-specific receipt proves APPLIED or NOT_APPLIED (17 §1); Zain does not retry them automatically.
5. Coverage (17 §2): when an agent runs a shell, interpreter or test runner, Zain cannot observe what that process does; this is shown as UNKNOWN. R1 makes no mission completion decision.
6. Ledger (17 §5): tamper-evident against corruption; anchored history verifiable against signed anchors; the unanchored recent interval is shown and is not protected against a same-user attacker.
7. Browser (R1 boundary): agents cannot drive the browser in this release.
8. Review (K-04/K-08): delegated review on qualified routes reads only the approved snapshot; it is advisory, not acceptance authority.
Not claimed:
- protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.
- Approval level UNENROLLED boundary: hardware-bound user presence, display integrity, or tamper-resistant approval binding.
```

## 4. Explicit Release Boundary (`21 §3`)

- **Not claimed in R1:** protection against a compromised Zain Server, same-user malware, processes escaping via system services, network effects of shells, or anything on macOS/Linux.
- OpenCode, Pi, and arbitrary CLI agents in terminals are untrusted workers in R1.
