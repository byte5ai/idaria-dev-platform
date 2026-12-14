# Seams — everything this package used to get from the kernel

The dev-platform tree reached outside itself in exactly **nine** places (S1–S9);
S10 is the model gateway the plugin moved onto in 0.4.0. Six were
kernel modules; three were private kernel workspace packages. None of them survive as
an import: a plugin has no module graph into its host.

Each seam below states what it was, how it is satisfied now, and — where the
answer is worse than what the kernel had — **what that costs**. The costs are recorded
here rather than discovered later, because a capability that quietly stopped
working is the failure mode this whole extraction has to avoid.

| # | Was | Now | Cost |
|---|---|---|---|
| S1 | `secrets/vault.ts` → `SecretVault` | `secretVaultFromContext(ctx.secrets)` | none |
| S2 | `services/githubAppJwt.ts` → `mintAppJwt` | capability-first, local RS256 fallback | none functionally; a duplicated primitive |
| S3 | `services/ssrfGuard.ts` → 2 predicates | reimplemented locally | none |
| S4 | `conductor/runExecutor.ts` → `parseIsoDurationMs` | reimplemented locally | none |
| S5 | `issues/githubOAuthProvider` + `deviceFlowStore` | store reimplemented, provider left an interface | **device-flow onboarding is dormant** |
| S6 | `@idaria/usage-telemetry` | pricing copied; ledger degraded to a counted no-op | **no cost-dashboard rows**; budgets unaffected |
| S7 | `ConductorGroupStore` (via `index.ts`) | optional `conductorGroups@1`, else fail-closed | **group-principal gates unapprovable** |
| S8 | `turnContext` (via `index.ts`) | `ctx.services.get('turnContext')` | chat tools unregistered without it |
| S9 | `@idaria/orchestrator` → `TaskStore` | **not ported** — see "Deliberate non-moves" | none (zero consumers) |
| S10 | Vault provider key + direct `fetch` to the provider | the kernel's model gateway: `adminJobs@1` + `modelPassthrough@1` | **no model access on a kernel without it** (503, no fallback) |

---

## S1 — the vault

`githubApp/appStore.ts`, `devRepoCredentials.ts` and the assembly take a
`SecretVault` and address it as `vault.<op>(agentId, key, …)`. The kernel's concrete
vault is not a capability; `ctx.secrets` is, and it is **already scoped to the
calling plugin** — there is no `agentId` argument because there is no way to name
another plugin's namespace.

`host/vault.ts` keeps the interface verbatim so the three units compile
unchanged, and adapts `ctx.secrets` to it. The adapter **throws** on any
namespace other than `core:dev-platform` rather than silently accepting it. Under
the kernel that argument selected a subsystem; here it cannot, and an adapter that
ignored a foreign namespace would hide a real mistake behind a write that looked
successful.

Requires `permissions.secrets.runtime_write` — the plugin persists GitHub App
signing material and per-repo clone tokens as an administrator connects repositories.
`activate()` refuses without it rather than degrading to a vault that drops
writes.

## S2 — the GitHub App JWT minter

`implementation.md` §5 is explicit: **`githubAppJwt` must not follow dev-platform
out.** It was moved *into* the kernel to close the one kernel→devplatform reverse
dependency, and sending it here would recreate that leak across a repo boundary.

The rule §5 protects is about the **direction of the dependency**, and this
package honours it: nothing in the kernel imports from here.

The clean resolution is a capability — `ctx.services.get('githubAppJwt')`. **The kernel
does not publish one** (verified against the C6+C7 contract surface: no
`provide('githubAppJwt', …)` anywhere in `middleware/src`). So the seam is
written capability-first — `installAppJwtMinter()` takes the host's minter when
one appears, needing no change here — and falls back to a local RS256 signer over
`node:crypto`.

**This is the top item for a kernel follow-up.** The fallback is ~20 lines of RFC
7519 with no version skew to drift against, but §5's instinct is right: a
security primitive is the last thing to duplicate. Publishing `githubAppJwt@1`
from the kernel deletes the fallback and costs one manifest line here.

## S3 — the SSRF predicates

`deriveJobPolicy.ts` uses `isInternalHost` and `isInternalIp` to stop an
administrator's egress allowlist naming a private address a runner could pivot
through. Both are pure predicates over RFC 1918 / link-local / unique-local
literals — no kernel state, no config, no DNS. `assertPublicHttpsUrl`, which *does*
resolve DNS, is not used here and is deliberately **not** copied.

`test/hostSeams.test.ts` pins the notation-evasion cases (bracketed IPv6, zone
index, IPv4-mapped IPv6): a guard that can be walked around by changing the
notation is not a guard.

## S4 — `parseIsoDurationMs`

`pipeline/gateStore.ts` reached into the Conductor's 900-line run executor for one
pure function: parsing the ISO-8601 duration an administrator writes into
`dev_repos.gate_deadline_iso`. The Conductor is not a capability a plugin can
ask for. Reimplemented, including the `null`-for-non-positive rule — a deadline of
zero is not a deadline, and returning `0` would expire every gate on its first
sweep.

## S5 — device-flow onboarding · **DORMANT**

`routes/devPlatformShared.ts` imports `GitHubDeviceFlowProvider` and
`DeviceFlowStore` as **types only**, to describe an optional dependency the dev
platform never constructed — `index.ts` built both and passed them in.

The split here is by coupling, not size. `DeviceFlowStore` has no kernel coupling at
all and is reimplemented in full (including `isTooSoon`'s 0.8 slack factor, which
the routes depend on). `GitHubDeviceFlowProvider` stays an **interface**: the
concrete one holds the kernel's OAuth client id, and reimplementing it would mean
standing up a second GitHub OAuth client, not porting one.

**Cost:** `activate()` passes no `deviceFlow`, so `POST /repos/:id/connect/device*`
answers "not configured". **PAT onboarding is unaffected**, and `github_app`
onboarding — the recommended path, and the only one that yields scoped, revocable,
single-repo tokens — never used this at all.

**To close it:** implement the provider against GitHub's documented device-flow
endpoints using the `DEV_PLATFORM_GITHUB_CLIENT_ID` the config already resolves.
Roughly 80 lines, no kernel change.

## S6 — usage telemetry · **LEDGER DEGRADED**

The package splits cleanly and the halves get different treatment.

**Pricing — copied verbatim.** `pricing.ts` is a pure price table plus arithmetic.
It is reproduced unchanged so per-job budget enforcement computes the same dollars
it did in the kernel.

**The ledger — a counted no-op.** `recordUsage` appends to the kernel's `usage_events`,
feeding the kernel's cost dashboard. A plugin has no business writing there and there is
no `usageTelemetry` capability to reach it through.

**What this does NOT cost:** the ledger is not the enforcement path. Per-job
budgets are metered from `dev_jobs` / `dev_job_usage` — this plugin's own tables,
migrated by this plugin — through `llmProxyAccounting`. Dropping the ledger write
loses a row in an administrator dashboard; it does not loosen a single budget, cap or
refusal.

Both call sites already took the recorder as an injected seam with a default, so
`installUsageRecorder()` wires a host capability the moment one exists. Until
then the drops are **counted** and surfaced in the deactivate log, so the gap is
visible in operations rather than only in this file.

## S7 — group-principal gate holders · **FAIL-CLOSED**

W2 gates whose approver is a **group** resolve their live holder set against the
Conductor group store. `index.ts` built a `ConductorGroupStore(graphPool)` and
passed `resolve` in. The kernel publishes `conductorAwaitResolver`,
`conductorChannelBindings` and `conductorEventRouter` — but **no group store**.

`activate()` looks for `conductorGroups@1` and, absent it, leaves the assembly's own
default: an empty holder set.

**Cost, stated plainly:** a repository configured with `approver_group_key` opens
gates **nobody can approve**, and the job waits until its deadline expires. That
is the safe direction — a gate approvable by anyone would be the unsafe one — but
it is a real regression, so `activate()` logs it by name at startup rather than
letting an administrator discover it when a job sits in `waiting`.

**Workaround:** configure a **user** approver instead of a group. **To close it:**
publish `conductorGroups@1` from the kernel; this package needs no change beyond the
manifest line it already declares.

Reading the group table directly through the granted pool was considered and
rejected: it would couple this package to a kernel table's schema across a repo
boundary — precisely the coupling this epic exists to remove.

## S8 — the turn context

The chat dev-job tools authorize **per call** against the human driving the turn
(`turnContext.current()?.userId`); no user id means the tools refuse. That
resolution IS the authorization envelope.

`NativeToolHandler` is `(input) => Promise<string>` — no turn context — but the kernel
publishes `turnContext` as a capability, so `ctx.services.get('turnContext')`
reaches it.

Without the capability the three tools are **not registered at all**. Registering
them would publish three tools that refuse every call, which is worse than not
offering them: the model keeps trying and the administrator reads the refusals as a bug.

## S9 — the generic task store · **NOT PORTED**

See "Deliberate non-moves".

## S10 — model access · **THE KERNEL'S MODEL GATEWAY**

The dev platform is a **system function** (spec 2042 §5.10). Its model access goes
through the kernel's model gateway; **it holds no model-provider key** and makes
no provider call itself.

Until 0.3.x the model proxy read the provider key from its own vault namespace
(`core:dev-platform` / `llm/<provider>/api_key`) and called the provider with
`fetch`. Now:

- **`adminJobs@1`** opens one kernel ADMIN JOB per dev job
  (`llmAdminJobs.ts`): lazily, on the dev job's first proxied call; cached by
  dev-job id and reused; `budgetCalls` from `llm_max_model_calls` (default
  2000), `deadlineMs` = the dev job's remaining wall clock plus a minute,
  `effects: ['pull_request']`, `startedBy` = the dev job's requester. It is
  ended by the finalize choke point's revoker registry — every terminal path —
  and by the proxy when it sees a terminal job; a dev job ended once can never
  open another. Plugin deactivation ends every open one.
- **`modelPassthrough@1`** forwards each `POST /v1/messages` inside that job.
  The kernel adds the instance's Anthropic credentials and admits the call
  against the job's budget, deadline, cancel and kill switch.

Every protection the proxy had stays where it was: job-token auth, the
terminal and `budget_exceeded` pre-gates, the model allowlist on the
canonicalised body, the request-header allowlist (applied before the kernel
sees the request), the body size cap, the `max_tokens` clamp, the W4 cost
budget, usage recording, 429 pass-through, 5xx/connect retry-once before the
first byte, streaming and mid-stream truncation metering.

**One protection moved:** response redaction. The plugin never has the key,
so the exact-key scrub now happens in the KERNEL: `modelPassthrough@1` drops
auth-like response headers and scrubs the instance key from the response
body, across stream chunks too (byte5ai/idaria#2140). The proxy additionally
redacts the *shape* of an Anthropic credential (`sk-ant-` + 20 or more
`[A-Za-z0-9_-]`) from every response byte, streamed or buffered, as defence
in depth (`llmProxyRedaction.ts`), and still strips auth-like response
headers itself.

Gateway refusals are answered at once, as JSON, never retried
(`host/modelGateway.ts`): call budget or daily operator budget used up → 402;
cancelled or past its deadline → 410; kill switch → 403; no Anthropic
credentials on the instance → 503 `model_passthrough.no_credentials`.

**Cost:** on a kernel without the two services (older than plugin-api 1.78.0,
or the plugin not installed as a system function) the plugin still activates, but
the proxy answers every model call 503 `devplatform.model_gateway_unavailable`.
There is deliberately no fallback to a direct provider call.

The service types are declared structurally in `host/modelGateway.ts`, like
`DevPlatformPluginContext`: CI type-checks against the kernel `main`, and the
kernel's error classes are matched by `name`, never by `instanceof`.

---

## Deliberate non-moves

Recorded here so a later reader does not mistake an omission for an oversight.

### `devJobTaskStore.ts` (+ its two suites)

An adapter from `dev_job` onto the kernel's generic long-running-task seam
(`@idaria/orchestrator`'s `TaskStore`). **Verified zero production consumers** —
across `src/`, `packages/` and `test/`, the only files that reference
`DevJobTaskStore` are its own two test files.

Its counterpart contract is a private kernel workspace package with **no
plugin-facing capability**. Porting it would mean vendoring ~200 lines of the kernel
contract types to serve an adapter nothing calls — exactly the speculative
generality this epic removed elsewhere.

**Re-add when** the kernel publishes a `taskStore@1` capability *and* something
consumes it.

### `triggers/trackerRegistry.ts` (+ its suite)

**DELETED**, per `dormant-capabilities.md` #4, and replaced by
`triggers/trackerResolver.ts`. The seam is inverted: the Jira/Linear plugin
becomes the **provider** (`provides: ["devTracker.jira@1"]`) and dev-platform the
**consumer**, resolving late per repo per sweep. The registry's plugin-map half
became a `services.get` lookup; its GitHub-fallback half folded into the
resolver. Nothing was left to move.

One behaviour deliberately **changed**: a repo declaring `tracker_kind` with no
installed provider is now **skipped with a named log line** instead of silently
falling through to GitHub Issues. The administrator asked for Jira; quietly polling
GitHub Issues creates jobs from the wrong tickets.

### P4 cargo — `daemonProtocol`, `goldenFixture`, `composeTopology` suites

Three suites assert against `sidecars/dev-runner-daemon`,
`packages/dev-runner-shim` and `docker-compose.dev-platform.yaml`. Those artifacts
move in **P4**; the suites move with them. `src/daemonProtocol.ts` itself IS
ported — only the cross-artifact parity test waits for its counterpart.

### Dormant-capability verdicts applied

| # | Capability | Verdict | Applied |
|---|---|---|---|
| 1 | Conductor `dev.job` step | DELETE | Already deleted in the kernel by C5 (#554). Verified absent — nothing to carry. |
| 2 | `ctx.devJobs` | DELETE | Applied upstream in C2b. `devJobsHostService.ts` is the surviving read-side residue the chat surface uses, and ports normally. |
| 3 | Tracker polling | DEFER-AND-HARDEN | Ported; `tracker_polling_enabled` ships **off**, and turning it on logs that nothing polls. Six hardening fixes gate switch-on. |
| 4 | `TrackerRegistry` | DELETE | Not ported. Seam inverted (above). |
| 5 | Comment-back | REWRITE at P3 | Ported **unchanged and dormant**. Its transport is already a pure injection point (`postComment(target, body)`), so the prescribed rewrite reduces to a rename — and the `trackerContract.ts` it was to be rewritten *against* was never frozen in Phase A. Rewriting against a contract that does not exist would be inventing one. |
| — | `devJobConductorBridge.ts` | DELETE (plan.md §7) | Verified already deleted in the kernel by C5 (#554); it exists in no branch this port was built from. The instruction is satisfied by absence, not by an act. |

---

## Required the kernel capabilities — the follow-up list

Ordered by what they cost while missing.

1. **`conductorGroups@1`** — closes S7. Group-principal gates are unapprovable
   without it. The largest functional gap.
2. **`githubAppJwt@1`** — closes S2 and honours `implementation.md` §5 fully.
3. **`usageTelemetry@1`** — closes S6's ledger half. Cosmetic for enforcement,
   real for the administrator's cost dashboard.
4. **`taskStore@1`** — would let S9 come back, if anything ever consumes it.
