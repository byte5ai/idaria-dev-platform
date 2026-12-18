# Changelog

All notable changes to `@idaria/dev-platform`. The version that matters is
`packages/plugin/manifest.yaml` — the idaria Hub reads the manifest, and `npm run
package` aborts if it disagrees with `packages/plugin/package.json`.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). This
project versions the ARTIFACT, not the repository: a release is a ZIP an
administrator can install, so anything that does not change the ZIP does not get a
version.

## 0.6.0

Was prepared as 0.5.2; the kernel's renamed code names make it a breaking
release.

### Breaking: the kernel's glossary code names (byte5ai/idaria#2978)

The kernel renamed its code names to the product glossary as a hard cut, with
plugin-api 2.0.0. This release follows; it does not run on a kernel with
plugin-api 1.x, and 0.5.x does not install on a kernel with 2.x.

- `compat.core` is `>=2.4.0 <3.0` and `@idaria/plugin-api` is pinned at 2.4.0,
  the version the next kernel ships.
- `identity.kind` is `system-function` (was `system-module`, refused by name).
- The model gateway is read as `adminJobs@1` (was `operatorJobs@1`, refused by
  name); the optional capability for a gate's approver group is declared as
  `conductorGroups@1` (was `conductorRoles@1`; no kernel provides either yet).
- A gate's approver group: the column is `dev_repos.approver_group_key` (was
  `approver_role_key`), the gate principal kind is `group` (was `role`), in the
  database, in the routes' JSON and in the code. The kernel's migration 0154
  moves both on a database that has the tables. The new plugin migration
  `0031_dev_platform_group_principals.js` does the same for a database that
  gets the tables after that kernel migration ran (a first install). It is the
  first migration with no kernel original: hand-written, idempotent, without a
  ledger witness.
- Error codes: `dev.admin_budget_exhausted` (was
  `dev.operator_budget_exhausted`), `devplatform.subscription_admin_only` (was
  `devplatform.subscription_operator_only`). A job cancelled from idaria Admin
  records the reason "cancelled by admin".
- Own names follow: `llmAdminJobs.ts`, `devJobAgentTool.ts`,
  `adminApprovedGate`, `resolveGroupMembers`. The startup log line about a
  missing `conductorGroups@1` and the note an approved diff-policy gate writes
  into its review artifact say group and admin.

Unchanged on purpose: the plugin id, the nine adopted migration files and
their bytes, the ledger name, the `llm_*` setup keys, the gate's
`resolvedHolders` and `devplatform.gate_not_holder` (who may resolve a gate is
its holder, not a group member), the session's account `role`, the compose
service `middleware`, `docs/OPERATOR-GUIDE.md`.

### Build

- A kernel checkout is read under `kernel/` (was `middleware/`): the base
  migrations for the Postgres suites (`IDARIA_CORE_DIR`, CI's sparse checkout)
  and `codegen-migrations.mjs`.
- `@idaria/plugin-api` comes from npm (ADR 0405); building needs no idaria
  checkout and `npm run link:core` is gone. `npm run package` fails if that
  version and the `compat.core` lower bound differ.

### Changed

- **The default `max_tokens` clamp is 32000** (was 8192, #19). Thinking counts
  toward `max_tokens`, so 8192 cut long agentic turns off mid-thought. The
  help text of `llm_max_output_tokens` now says what the value bounds: the
  output share of a budget overshoot, per call in flight.
- **Texts use the words of the binding glossary of 2026-12-08**
  (`docs/terminology.md` in byte5ai/idaria): administrator (was operator),
  kernel (was core, middleware), model (was LLM), system function (was system
  module), idaria Hub or store (was hub), agent or agent runtime (was
  orchestrator), group (was role, for a gate's approvers). This covers the
  manifest texts in both locales, the UI messages, error and log messages,
  tool descriptions, the job brief headings (`## Administrator answers`,
  `## Administrator rejection`), docs and code comments. The old anchor
  `#4-the-two-operator-grants` of the guide still resolves.
  The kernel's web interface is called idaria Admin (README, guide, plugin
  README, the clarify comment a job posts on its issue).

### Fixed

- **A response that ends before its final usage is billed at `max_tokens`**
  for output (#19). When the runner hung up, the upstream reset, the stream
  ended on an `error` event, or the buffer ceiling cut a response, the proxy
  used to bill the output it had seen so far, often 1 token from
  `message_start`, although the provider kept generating until the abort
  reached it. Now it bills the `max_tokens` the call was sent with (or the
  reported count if higher), so the output estimate never favours the budget.
  The same holds for a runner that hangs up before the upstream answered.
  Input stays as reported; without a `message_start` it is billed as 0 and
  logged. The estimate also reaches the usage ledger, so an aborted call shows
  its upper bound there, not a measurement.
- **An extended-thinking `budget_tokens` shrinks with the clamp** (#19). It must
  stay below `max_tokens`; a clamped call used to answer 400. It now scales by
  the clamp's ratio and never drops below the API minimum of 1024; a clamp too
  small for that runs the call without thinking.
- **The runner raises the `claude` CLI's API timeout to 30 minutes** (#19,
  `API_TIMEOUT_MS`, default 600 s). The proxy meters a response before it sends
  the first byte, so the CLI waits for the whole generation before it sees
  headers. Ships with the runner image, which the merge rebuilds. This is one
  link of the chain: other timeouts on the way (the CLI's own idle limit, the
  runner daemon's egress proxy) can still end a long silent wait earlier.

### Administrator notes

- **An instance that saved `llm_max_output_tokens` keeps its value.** If the
  field holds the old default 8192, raise it to 32000 by hand; only instances
  that never saved the field get the new default.
- **Opus 5.5 still needs the allowlist entry** from 0.5.1: add
  `claude-opus-5-5` to `llm_allowed_models`.
- `DEV_PLATFORM_LLM_ALLOWED_MODELS` in `docker-compose.dev-platform.yaml` is
  not read by the plugin; it stays only as a reference.

## 0.5.1 — unreleased

### Fixed

- **`claude-opus-5-5` is priced** at $4/$20 per MTok with $0.20 cache reads
  (#20), the same values as core's price table. It used to fall through to the
  opus family ($5/$25), over-billing Opus 5.5 jobs by about 25 % and ending
  them on budget early. **To run Opus 5.5 jobs, add `claude-opus-5-5` to the
  `llm_allowed_models` setup field**; the plugin reads its allowlist only from
  there.
- **The runner daemon's job-policy lookup enforces its own deadline** (#23).
  A middleware that sent one body byte and stalled could hold the lookup for
  about 300 s instead of the 10 s timeout; the deadline no longer depends on
  fetch honouring the abort signal. A stall before headers still answers 503,
  a stalled body 502.

### Removed

- The unused plugin-side `pipeline/phasePrompts.ts` (#20). The runner shim's
  copy is the one that reaches the model; it now carries the prompt tests.

## 0.5.0 — 2026-11-30

The product is now called idaria (byte5ai/idaria ADR-0362, hard cut). Needs
idaria core with `@idaria/plugin-api` 1.114.0, the first kernel under the new
name; `compat.core` is `>=1.114.0 <2.0`.

### Changed

<!-- rebrand-keep:start -->
- **Plugin id `@omadia/dev-platform` → `@idaria/dev-platform`**, workspace
  packages `@omadia/dev-platform-plugin-api`, `@omadia/dev-runner-shim`,
  `@omadia/dev-platform-ui`, `@omadia/dev-runner-daemon` → `@idaria/…`.
- **SQL ledger `plg_omadia_dev_platform_migrations` →
  `plg_idaria_dev_platform_migrations`** (manifest and `handoff-plan.json`).
  The `dev_*` tables keep their names. The nine migration files are unchanged,
  byte for byte, so their checksums are too.
- **Runner contract renamed on both sides:** every `OMADIA_*` variable the
  plugin and the daemon hand a job (`OMADIA_JOB_ID`, `OMADIA_JOB_TOKEN`,
  `OMADIA_JOB_BASE_URL`, `OMADIA_WORKSPACE`, `OMADIA_CLI_BIN`,
  `OMADIA_LLM_ENV_ALLOWED`, `OMADIA_ANTHROPIC_*`, `OMADIA_PIPELINE_MODE`,
  `OMADIA_PHASE_ARTIFACT`, …) is `IDARIA_*`, and the numstat marker is
  `===IDARIA-DEV-RUNNER-NUMSTAT-V1===`. **A runner image built before 0.5.0
  cannot run a 0.5.0 job**: the image is now
  `ghcr.io/byte5ai/idaria-dev-platform-runner`, published by
  `release-runner-image.yml` and signed by
  `byte5ai/idaria-dev-platform`'s workflow identity. The daemon reads
  `IDARIA_INTERNAL_API_URL` (was `OMADIA_INTERNAL_API_URL`).
- **New jobs push `idaria/job-…` branches**; only that prefix may be created.
  Branches of earlier jobs stay as they are in your repositories.
- **Docker resources carry `ai.idaria.dev.*` labels and `idaria-job-<id>`
  names; Fly machines carry `idaria_job_id` / `idaria_lease_expires_at`
  metadata.** Drain running jobs before upgrading: the new daemon and the Fly
  reaper do not see resources created under the old labels.
- Default trigger label for newly registered repositories is `idaria-dev`
  (core migration 0126 sets the column default); registered repositories keep
  the label they store, which is also their GitHub issue label. The GitHub App
  created by the manifest flow is named `idaria-dev`; existing Apps keep theirs.
  Default commit author `idaria dev platform <dev-platform@idaria.ai>`.
<!-- rebrand-keep:end -->

### Kept on purpose

<!-- rebrand-keep:start -->
- The `/*__OMADIA_SQL_BEGIN__*/` sentinels inside `migrations/*.js`: they are
  bytes of already-applied files whose sha256 the plugin ledger stores.
- The `<!-- omadia-dev job=… -->` marker in tracker comments: the idempotency
  key the pre-post scan matches against comments already on GitHub.
<!-- rebrand-keep:end -->

### Fixed

- Chat tool handlers are typed `NativeTextToolHandler`, so the plugin
  type-checks against plugin-api 1.86.0 and later.
- **A new repository gets the trigger label `idaria-dev` written explicitly.**
  `createRepo` used to leave `trigger_label` to the column default, which the
  frozen migration `0027` still sets to the old brand; only core's own
  migration `0126` moves it. On a database this plugin migrated itself every
  new repo got the old label and every labelled webhook was dropped. Existing
  rows keep the label they store.

## 0.4.0 — unreleased

Needs idaria core with plugin-api 1.78.0 (byte5ai/idaria#2140); published only
after that kernel runs in production. Refs byte5ai/idaria#2053,
byte5ai/idaria#2042.

### Changed

- **A system module on the kernel's model gateway.** `identity.kind` is
  `system-module` (was `extension`), `compat.core` is `>=1.78.0 <2.0`. Its
  model access goes through the kernel's model gateway (`operatorJobs@1` +
  `modelPassthrough@1`, declared under `optional_requires:` because the kernel
  publishes them); **it holds no provider key.** The instance's Anthropic model
  provider must be configured. Each dev job's model calls run inside one kernel
  operator job, opened on its first call and ended when the job reaches a
  terminal status. See `packages/plugin/SEAMS.md` S10.
- The LLM proxy keeps every protection it had (job-token auth, terminal and
  budget pre-gates, model allowlist, request-header allowlist, body cap,
  `max_tokens` clamp, cost budget, usage recording, 429 pass-through, retry
  once before the first byte, streaming and truncation metering). The kernel
  scrubs the exact instance key (and auth-like headers) from the response;
  the proxy additionally redacts credential-shaped strings (`sk-ant-…`) as
  defence in depth, since the plugin no longer has the key.
- Gateway refusals answer the runner at once with a named JSON error: 402
  `dev.model_calls_exhausted` / `dev.operator_budget_exhausted`, 410
  `dev.model_call_refused.cancelled|deadline`, 403
  `dev.model_call_refused.kill_switch`, 503 `model_passthrough.no_credentials`.

### Added

- Setup field `llm_max_model_calls` (default 2000): the operator job's
  model-call budget per dev job.

### Removed

- `api.anthropic.com` from `permissions.network.outbound`; the plugin makes no
  provider call.
- The vault key `core:dev-platform` / `llm/<provider>/api_key` is no longer read,
  and the deployment env `DEV_PLATFORM_LLM_PROVIDER` /
  `DEV_PLATFORM_LLM_UPSTREAM_BASE_URL` is ignored. A kernel without the model
  gateway gets 503 `devplatform.model_gateway_unavailable` — there is no
  fallback to a direct provider call.

## 0.3.7 — 2026-10-28

### Fixed

- **Every view but the start view showed "Unknown route"**
  ([byte5ai/idaria#1466](https://github.com/byte5ai/idaria/issues/1466)). The
  screens were ported from core's `app/admin/dev-platform/…` pages and kept
  navigating to `/admin/dev-platform…`, which the plugin's hash router has
  never known. Tab switches, "Add repository", repository settings, opening a
  job, the phase rail, "back to jobs" and "back to repositories" all landed on
  `#/admin/dev-platform…`. All twelve call sites now go through
  `routes` in `packages/ui/src/lib/router.tsx`, which builds exactly the
  paths `matchRoute` resolves. `test/navigation.test.tsx` clicks the tabs and
  links, round-trips every builder through `matchRoute`, and fails on any
  source line that navigates to `/admin/dev-platform` again.
- **The repo budget input was unstyled in width.** It used `w-40`, which is not
  in `vocabulary/classes.txt`, so the host sheet never styled it; the
  vocabulary gate only started seeing it once the bundle changed shape. It now
  uses `w-32`.

## 0.3.6 — 2026-10-28

### Fixed

- **A theme, palette or language switch in the shell no longer reloads the
  Dev Platform** ([byte5ai/idaria#1480](https://github.com/byte5ai/idaria/issues/1480)).
  Core's host page re-keyed the iframe on every change, so the SPA started
  over on the hub screen and the operator lost the open job, a half-filled
  wizard and the scroll position. With core's new appearance channel the SPA
  posts `idaria:plugin-ui:ready` to its parent and applies each
  `idaria:plugin-ui:appearance` message in place: `data-theme`,
  `data-palette` and `lang` on `<html>`, and the locale through the i18n
  provider, without leaving the current hash route. Messages are only accepted
  from the parent window on this origin and are validated like the query
  string. A core without the channel ignores `ready` and keeps reloading as
  before (`packages/ui/src/lib/hostAppearance.ts`).

## 0.3.4 — 2026-08-21

Two supply-chain fixes with the same shape: a guarantee that had stopped being
checked, and a window that had stopped being temporary.

### Fixed

- **`npm run package` now gates on a green build**
  ([#11](https://github.com/byte5ai/idaria-dev-platform/issues/11)). It used to
  stage whatever `dist/` and `ui/` happened to contain. During the 0.3.1
  acceptance run that produced `idaria-dev-platform-0.3.1.zip` at **142,081
  bytes instead of 537,065**, from a `tsc` that had FAILED: `dist/` had been
  deleted, the stale `*.tsbuildinfo` beside it told the compiler there was
  nothing to do, and the archive came out with no UI bundle and otherwise
  indistinguishable from a valid artifact. It uploaded, installed, activated,
  and 404'd when the operator clicked the nav entry.

  `scripts/build-zip.mjs` now **deletes** the build outputs *and* their
  `*.tsbuildinfo` (`plugin-api`, `runner-shim`, `plugin`, and the `ui/` that
  `packages/ui` writes into this package), runs `npm run build` from the
  repository root, and refuses to package on a non-zero exit. Checking for the
  presence of `dist/plugin.js` would not have caught the original bug — the file
  was there, from the previous version.

### Added

- **A payload gate over the staged archive**, in the new
  `packages/plugin/scripts/package-payload.mjs`. It asserts `dist/plugin.js`,
  every `migrations/*.js` (counted against the SOURCE directory, floor of nine),
  `ui/index.html` plus at least one hashed `ui/assets/index-<hash>.js`,
  `handoff-plan.json`, `manifest.yaml`, `package.json` and the in-ZIP
  `README.md`; and that no `.map`, `.css`, `node_modules/` or `.tsbuildinfo` is
  present. Every problem is collected and reported **together** — one broken
  build should cost one edit-run cycle, not one per missing thing. A size floor
  (400 KB) and ceiling (2 MB) sit behind that as a backstop for whatever the
  named assertions did not think of.

  Driven from both ends: `test/packagePayload.test.ts` runs the gate over
  synthetic stages (good stage, then one defect at a time — `ui/` absent, a
  `.map` that sneaks past the prune, a short migration set, a staged
  `node_modules`), and `test/packagedArtifact.test.ts` runs the same gate over
  the archive the checkout actually staged, so the fixtures cannot drift into
  describing a payload nobody ships.

- **`README.md` is a REQUIRED payload file**, not an optional one. The hub
  renders a storefront page from the manifest and links no repository, so an
  operator inspecting an unzipped plugin has this file or has nothing.

### Changed

- **The cosign certificate identity is NARROWED** (epic #470 P4, decision D5),
  on the schedule [docs/SUPPLY_CHAIN.md](./docs/SUPPLY_CHAIN.md) wrote down: one
  release after the first image published from this repository, which was 0.3.2.
  `CORE_SIGNER_IDENTITY`, `TRANSITION_SIGNERS` and the `widened` branch of
  `resolveCertificateIdentity` are deleted. The default is now

  ```
  ^https://github\.com/byte5ai/idaria-dev-platform/\.github/workflows/release-runner-image\.yml@refs/(?:heads/main|tags/v[0-9]+\.[0-9]+\.[0-9]+)$
  ```

  renamed `DEFAULT_TRANSITION_IDENTITY_REGEXP` → `DEFAULT_IDENTITY_REGEXP`,
  because it is not a transition any more. The `verify` job in
  `release-runner-image.yml` carries the identical string; the daemon suite fails
  if the two drift.

  The **ref** arm narrowed too, and this is the part with a consequence: it was
  `refs/(heads|tags)/<any ref>`, so a `workflow_dispatch` from *any* branch —
  including one any contributor can push — minted an identity the daemon
  accepted. It is now `refs/heads/main` or `refs/tags/vX.Y.Z`. A dispatch from a
  feature branch still builds and still pushes, and the image it signs is
  **refused by every daemon**. Release from `main` or from a version tag.

  `certificateIdentity.test.mjs` is the counter-proof: the cases that asserted
  the old signer is *accepted* now assert it is *rejected*, and the widening
  cases assert nothing is widened.

### ⚠️ Operator action — only if you pinned core's identity

A daemon whose `DEV_IMAGE_COSIGN_IDENTITY` still names
`byte5ai/idaria/.github/workflows/publish-images.yml` was widened for it
automatically in 0.3.2 and 0.3.3, with a warning at every boot. From 0.3.4 it is
not: that daemon will **refuse to start** on a newly published image, with an
`ImageVerificationError` naming the image. The fix is one variable —
`DEV_IMAGE_COSIGN_IDENTITY_REGEXP` set to the pattern above, which takes
precedence over the exact pin. See
[docs/SUPPLY_CHAIN.md](./docs/SUPPLY_CHAIN.md#%EF%B8%8F-if-your-daemon-still-pins-cores-identity).

A refusal rather than a silent downgrade is the intended shape: the alternative
was granting a retired publisher standing authority nobody re-confirmed.

## 0.3.3 — 2026-08-21

Documentation only — no plugin code changed. Core PR
[byte5ai/idaria#824](https://github.com/byte5ai/idaria/pull/824) (epic #470 C16)
gave the two operator grants a UI and one API route, so every place this plugin
told an operator to write an `INSERT` by hand and restart the middleware was
saying something that is no longer true. The artifact is re-cut because the
in-ZIP `README.md` and the manifest's `setup.guide` — which an operator reads
*inside* the install wizard, on the step before the one that now asks — are part
of the ZIP.

### Changed

- **The grants are documented as a UI flow, not a database procedure.**
  [Operator Guide §4](./docs/OPERATOR-GUIDE.md#4-the-two-operator-grants) now
  leads with the install wizard's **Permissions** step and the plugin page's
  **Permissions** panel (`#grants`), and states that both take effect in
  process — **no middleware restart**. The unified route
  `GET|PUT /api/v1/admin/runtime/installed/:id/grants` with
  `{ sql?, public_paths? }` is kept as the automation path, alongside the
  older `…/public-paths` route, which #824 preserves unchanged as an alias.

  The same rewrite lands in `README.md`, the in-ZIP
  `packages/plugin/README.md`, and `setup.guide` **en + de** in the manifest.
  The German copy uses the shipped UI labels (*Freigeben & aktivieren*,
  *Überspringen*, *Übernehmen*), so the guide and the buttons next to it agree.

- **Skipping the SQL grant is documented as a supported outcome.** This plugin
  reaches for the database in `activate()`, so declining leaves it `errored` —
  and the wizard says so rather than guessing. That is now written down, with
  the recovery (grant from the panel; no reinstall, no restart), because an
  operator who meets `errored` without having been told to expect it reads it
  as a broken install.

- **Uninstall purges both grant tables** on a core with #824, so a reinstall
  starts un-granted and asks again instead of inheriting the previous package's
  database access and unauthenticated surface. §10 said the opposite, which was
  true when it was written.

- **`scripts/acceptance-local.mjs` drives the real operator path.** It probes
  for the unified route and, when the core under test ships it, grants **after**
  install over that route — the same call the wizard's *Grant & activate*
  makes — and asserts the plugin comes back `active` out of the PUT, which is
  the in-process re-activation actually working. Without the route it falls
  back to the pre-#824 pair (hand INSERT before activation, `…/public-paths`
  after) and the report names which ran. `§3.15` stops being permanently
  undecided: purged grant rows are a PASS, rows left behind are a FAIL on a
  core that promised to clear them and a BLOCKED on one that never did.

  A consequence worth stating: on a #824 core the install now legitimately
  reports `errored` between *configure* and *grant*, so the harness treats that
  as the documented state rather than a failure. Calling it a FAIL would turn
  the run red on the exact flow it exists to prove.

- **`compat.core` is unchanged** at `>=1.5 <2.0`. #824 changed no
  `@idaria/plugin-api` type, so there is no version to name and nothing to
  raise: it changed how an operator *answers* the permissions, not what this
  manifest declares. The manifest comment now records that, next to the C11 and
  C15 entries, so the next person does not have to re-derive it.

### Known

- **Cores older than #824 are unaffected and still documented.** The hand
  `INSERT` plus restart moved to
  [Operator Guide Appendix A](./docs/OPERATOR-GUIDE.md#appendix-a--older-cores)
  rather than being deleted — a plugin release outlives the core release it was
  written against, and the version number cannot distinguish them. §4 gives the
  one-line probe that can: `GET …/grants` answers 200 on a core that has it.

- **G4 is only partly closed.** #824 made the *re-activation* path truthful, so
  a grant applied from the panel records `errored` with its reason instead of
  swallowing the hook's failure. The **install** path still writes `active`
  before running the hook, so the original sharp edge survives on a fresh
  install (§12).

## 0.3.2 — 2026-08-21

The runner image is now published **automatically from this repository**. No
plugin code changed; the artifact is re-cut because the image an operator is
told to pin has a new name.

### Changed

- **The runner image is `ghcr.io/byte5ai/idaria-dev-platform-runner`** (was
  `ghcr.io/byte5ai/idaria-dev-runner`), and it builds on every runner-relevant
  push to `main` (`:main`, `:sha-<short>`) and on every `v*` tag (`:<version>`,
  `:latest`). Previously it built never.

  The old package was created by — and therefore owned by — `byte5ai/idaria`.
  GitHub scopes a container package to its creating repository, so this repo's
  `packages: write` token was necessary and **not sufficient**: the package also
  had to grant this repository write access, an org-level action nobody had
  taken. The workflow was consequently `workflow_dispatch`/tag-only so the gap
  would not become permanently red CI, and the image was never built once.

  Renaming to a package this repository creates on first push makes the
  permission true by construction. Nothing to grant, so nothing to wait for.

  **Operators must repoint `DEV_RUNNER_IMAGE` / `DEV_RUNNER_ALLOWED_IMAGES` at
  the new repository.** The old name will not receive further builds.

- **`verify` job.** The workflow now pulls the digest it just pushed and runs
  `cosign verify` with the identical regexp the daemon ships as its default, so
  a publisher/consumer drift fails a CI job instead of a daemon refusing to boot
  on someone else's deployment. Provenance is attested once, explicitly
  (`cosign attest` + `actions/attest-build-provenance`), rather than twice.

- **`linux/amd64` only.** arm64 would build, under QEMU, at roughly an order of
  magnitude more wall-clock — charged to every merge now that the build is
  automatic, for an architecture no job runs on. If an arm64 consumer appears it
  gets a native `ubuntu-24.04-arm` matrix leg, not an emulated platform.

### Known

- A brand-new GHCR package is **private** regardless of repository visibility.
  The publish job attempts to flip it and prints the exact command when the
  workflow token is not enough; making it public is a one-time org-owner action.

## 0.3.1 — 2026-08-21

Declares the ledger handoff in the manifest so the KERNEL performs it, closing
gap G7 of the 2026-08-21 acceptance run (core issue byte5ai/idaria#814, epic
#470 C15). Requires `@idaria/plugin-api` **1.6.0**; older cores ignore the new
key and keep the previous behaviour.

### Fixed

- **The C11 ledger handoff could never actually seed.** `activate()` calls
  `ctx.sql.seedLedger` before `runMigrations`, exactly as C11 documented — but
  core runs `permissions.sql.migrations` ITSELF, before `activate()`, so by the
  time the plugin got control all nine ledger rows were already written. The
  handoff could only ever report `alreadySeeded`, and `skippedNoWitness` — the
  one alarm the feature exists to raise — never fired. The acceptance run
  measured `0 seeded, 9 already seeded` on the exact upgrade the feature was
  built for, and nothing went red: that line is indistinguishable from a healthy
  re-run.

  This was not fixable from inside the plugin. Core calls the runner before
  handing over control, and the witnesses are knowledge only this plugin has.
  So the plan is now DECLARED and core executes it first.

### Changed

- **`permissions.sql.handoff: handoff-plan.json`.** The kernel reads the plan
  and runs the handoff ahead of its own migration runner. The file is the one
  already in the ZIP — the same one `plugin-ledger-handoff.mjs --plan` reads —
  so an operator can still dry-run the exact plan against production before
  installing anything.
- **The `activate()` `seedLedger` call stays, as the fallback.** On a kernel
  that honours `handoff` it reports `alreadySeeded`, which is correct once the
  work is done; on an older kernel it remains the only thing that performs the
  handoff at all. Removing it would silently drop adoption on every older core.

### Added

- `test/manifest.test.ts` pins the two things the declaration introduces: that
  `handoff` names a file the ZIP actually ships (declaring one the ZIP omits
  makes core refuse the activation outright, while every local test still
  passes), and that the plan satisfies core's STRICTER reader — no unknown keys
  (notably `dir`), no duplicate filenames, under the 128 KiB cap, every
  filename present in `migrations/`, and a `ledger` that agrees with the
  manifest's so core does not warn about a split-brain dry run.

### Documentation

The hub does not store `manifest.yaml`, it PROJECTS it: `parsePublish`
(`idaria-hub/lib/manifest.ts:113-231`) keeps a fixed set of fields and discards
the rest — including `optional_requires` and every comment in the file. So the
four capabilities this plugin is written to survive the absence of, and the
degradation it takes for each, were invisible to anyone deciding whether to
install it.

- **`setup.guide` (en + de)** now carries what the registry cannot: both
  operator grants and how to perform each, the Fly-versus-Docker runner choice,
  the ledger-handoff dry run, and a degradation table for every
  `optional_requires` capability. The German guide had fallen three sections
  behind English and is back at parity.
- **Every `setup.fields` entry carries `label` and `help` as `{ en, de }` maps**
  — the shape core normalises through `manifestLocalized.normalizeLocalized`
  (byte5ai/idaria#602). 21 fields, both locales.
- **`identity.description`** rewritten for the storefront card, and
  `categories` extended with `automation` and `github`; the hub builds its
  category selector from the union of published plugins' categories, so these
  are browse paths rather than tags.
- **A header comment recording the kept/stripped split** with `idaria-hub`
  file:line references, so the next operator-facing block does not get added
  somewhere that is discarded at publish time.
- **`docs/OPERATOR-GUIDE.md`** (new) — install, the two operator grants,
  credentials, runner backends, the migration handoff, uninstall/purge,
  troubleshooting and known issues, in one place.
- **`packages/plugin/README.md`**, which ships INSIDE the ZIP, still described
  0.1.0 ("Nothing yet", "no routes", "Permissions: none declared"). It is the
  first thing an operator reads after unzipping; rewritten for what this
  release actually does.
- **`README.md`** rewritten from "Status: P0 — scaffold" to the current
  release, with an architecture diagram; **`CONTRIBUTING.md`** gains a section
  on keeping the four operator-facing documents in step.

### Changed (documentation pass)

- **`compat.core` `>=1.0 <2.0` → `>=1.5 <2.0`.** `@idaria/plugin-api` 1.5.0 is
  the first core carrying C4, C6, C7, C9 and C11 — the surface this plugin
  cannot activate without. Core never semver-compares `compat_core`
  (`manifestLoader.ts:503`, `registryClient.ts:415` only carry the string
  through to the store view), which is precisely why it has to be honest rather
  than permissive. Note this release's own `permissions.sql.handoff` wants
  **1.6.0** and degrades cleanly below it, so it does not raise the floor.

## 0.3.0 — 2026-08-21

Verification pass against idaria core `origin/main` (`9feb3ad3`), the first core
that carries the whole C9–C11 contract surface: `optional_requires`,
`ctx.services.getOptional`, `pluginUi` nav entries, core migrations at boot, and
`ctx.sql.seedLedger` with the read-only witness fence. `@idaria/plugin-api` is
**1.5.0**.

### Fixed

- **The plugin could not activate against core `main` at all.** The nav entry
  hand-built a percent-encoded `href` (`/plugin-ui/%40idaria%2Fdev-platform`),
  which is the one spelling core's `HREF_SEGMENT` refuses — and #798
  deliberately kept that rule strict rather than widening it. `registerNav`
  threw, the throw propagated out of `activateInner`, and activation failed.
  The entry now declares `pluginUi: true` and the kernel renders the identical
  URL from the id it already holds (C9, closing gap G5 of the 2026-08-20
  acceptance run). `test/activate.test.ts` pins the shape: `pluginUi === true`
  and no `href`.

### Changed

- **`turnContext@1`, `githubAppJwt@1`, `usageTelemetry@1` and
  `conductorRoles@1` moved from `requires:` to `optional_requires:`.** Core's
  capability resolver and install gate read `requires:` only, so listing a
  survivable capability there made this plugin uninstallable on stock core for
  four capabilities `activate()` is explicitly written to live without — gap G2
  of the acceptance run. Each still logs the degradation it takes. `graphPool@1`
  stays the single hard requirement.
- **Optional capabilities resolve through `ctx.services.getOptional`** (added in
  plugin-api 1.4.0) instead of `ctx.services.get` inside a `try`. The accessor
  is called through an optional-method guard, so a core that predates it still
  activates through the `get()` fallback; a test drives both paths.

### Testing

- The `activate()` double is now faithful on two points it was lenient about:
  `services.get`/`getOptional` throw for a capability the manifest declares in
  neither list, and the declared set is **parsed from `manifest.yaml`** rather
  than restated in the test, so a forgotten manifest entry fails here instead of
  against a real core.
- `test/manifest.test.ts` asserts the exact `requires:` / `optional_requires:`
  sets, not just membership — the regression this guards against arrives one
  promoted line at a time.

### Unchanged, and verified so

- The nine `seedLedger` witnesses in `src/ledgerHandoff.ts` already satisfy the
  C11 fence: each is a single `SELECT` returning one boolean row, built from
  `to_regclass`, `information_schema.columns` or a `pg_constraint` join — no
  casts that throw on a missing relation, no multi-statement strings, no writes.
- `permissions.sql.ledger` is `plg_idaria_dev_platform_migrations`, inside the
  `plg_<sanitized-id>_` namespace the kernel enforces.

## 0.2.0 — 2026-08-20

The extraction itself. The Dev Platform moved out of idaria core into this
repository — plugin tree, operator SPA, runner sidecars and the migration
handoff (epic byte5ai/idaria#470, phases P2–P5 plus C11). Core stayed live and
unchanged throughout; this release is the copy that proves the destination
works, not the deletion of the origin. See `docs/ACCEPTANCE-RUN-2026-08-20.md`
for the run that closed it: **71 PASS / 0 FAIL / 2 BLOCKED** against
`main`+C6+C7.

### Added

- **The middleware tree (P3).** 60 of 62 dev-platform source files, 52 of 58
  suites and all nine migrations, ported against the C6 and C7 extension
  points: dev jobs, the analyze/plan/implement/review pipeline, gate and diff
  policy, the LLM budget proxy, HTTP routers, chat tools and background
  workers.
- **The operator SPA (P2).** The 28 files under core's
  `web-ui/app/admin/dev-platform/**` rebuilt as a standalone Vite/React 19
  bundle in `packages/ui`, shipped inside the ZIP as `ui/` and served by core at
  `/p/<pluginId>/ui/`. Four screens: hub, job detail, repo detail, add-repo
  wizard. `next-intl` became a 300-key-per-locale `src/lib/i18n.tsx`;
  `next/navigation` became a hash router, because a path route would 404 on
  reload against a static mount and a fragment never reaches the server.
  `scripts/check-ui-vocabulary.mjs` gates the build against the 690 classes core
  actually serves — all 334 Tailwind arbitrary values are gone, since the ZIP
  allowlist rejects that shape and a class core never saw renders unstyled
  rather than erroring.
- **Runner sidecars and the supply chain (P4).** `sidecars/dev-runner`,
  `sidecars/dev-runner-daemon` (control plane + egress proxy),
  `sidecars/dev-dind`, the protocol shim in `packages/runner-shim`, the compose
  overlay and the operator transcript CLI. Core's other four sidecars
  (pii-detector, privacy-detector-presidio, skillspector, updater) are core's
  and stayed there.
- **Migration handoff (C11).** `ctx.sql.seedLedger()` records core's already-run
  slots 0022–0030 as applied in this plugin's own ledger instead of re-applying
  all nine — but never on core's word alone. Each of the nine files carries a
  WITNESS in `src/ledgerHandoff.ts` proving the schema object it creates is
  actually present. `handoff-plan.json` ships in the ZIP so an operator can
  dry-run the handoff against production **before** installing.
- `scripts/acceptance-local.mjs` — an idempotent acceptance harness, 39 handler
  probes.

### Fixed

- **`activate()` double-registered every chat tool**, via `register` and
  `registerHandler` — two doors into one name-keyed kernel map that both throw
  on a duplicate. The root cause was a hand-narrowed context type missing the
  handler parameter, which made the correct call unwritable.
- **The ZIP shipped 145 sourcemaps** (1,736,840 bytes). Archive 965,433 →
  517,009 bytes.
- **The first ZIP was cut without `migrations/`** — it installed clean and then
  failed at activation with the plugin's nine tables absent. `migrations/` is
  now a required directory in `build-zip.mjs`, alongside `dist` and `ui`.
- **Parallel suites sharing one database claimed each other's jobs**, reporting
  defects that existed in neither. With a database configured the runner now
  switches to `--test-concurrency=1`; the pure run stays parallel.
- Two real defects surfaced by turning on the daemon's never-wired `typecheck`:
  `proxyClient.mjs` passed its abort callback as `withDeadline`'s third
  argument (`label`), so the abort never fired and a hung egress proxy leaked
  its fetch until process exit; and `buildEgressProxyClient` passed `tokens[0]`
  through unchecked, so an empty `DEV_RUNNER_DAEMON_TOKEN` authenticated the
  daemon to its own proxy as `Bearer undefined` — every job then saw 407 on
  every request, which inside a runner looks like a total network outage. Now a
  boot refusal.

### Reported upstream

Six core gaps found by the acceptance run and filed against idaria:
byte5ai/idaria#794, #795, #796, #797, #798, plus C12's static `publicPaths`
literals. None was plugin-side and none blocked staging.

## 0.1.0 — 2026-08-20

Scaffold. A repository that builds, tests and cuts a real, installable — and
deliberately empty — plugin artifact. **No dev-platform code had moved yet.**

That order was the point. A repository that cannot cut its own release artifact
ends up publishing from whatever tree someone last built in, a failure this
plugin set had already lived through when a package kept being released from a
frozen monorepo branch. The pipeline got proven while the payload was empty and
a mistake cost nothing.

### Added

- npm workspaces layout: `packages/plugin-api` (types-only),
  `packages/plugin`, `packages/ui`. Conventions follow
  `idaria-integration-odoo`: ESM, `tsc` build, the `@idaria/plugin-api` sibling
  linked by `file:` with a `"*"` peer, and a `build-zip.mjs` that emits a flat
  `out/<id>-<version>.zip`.
- `identity.kind: "extension"`, decided rather than defaulted.
  `toolPluginRuntime` activates only `tool`/`extension`/`integration`, and the
  agent-builder treats `kind === "integration"` as "an external system an agent
  may read from" — which the Dev Platform is not. There is no `platform` kind.
- Packaging guards, all mutation-checked rather than merely green: version
  drift, identity drift, a non-activatable kind, an uncommented permissions
  block, a missing locale and a missing build artifact each fail the build or
  the suite.
- CI that checks out this repo and `byte5ai/idaria` side by side, builds only
  `middleware/packages/plugin-api` from the sibling, then runs `npm ci`,
  typecheck, build, test and package, and uploads the ZIP.

### Fixed

- The first CI run went red on two traps that are invisible locally.
  `middleware/package.json` is an npm workspace root, so `npm install` run from
  inside `packages/plugin-api` is hijacked to the root and leaves the package's
  own `node_modules` empty — the local clean-room check had missed it by
  copying the package into a bare temp dir where no parent workspace exists.
  And `npx tsc` does not fail when TypeScript is absent: it downloads an
  unrelated abandoned `tsc` package and exits 1 with a misleading message. The
  compiler is now invoked by explicit path, and both notes are carried in
  README and CONTRIBUTING where a contributor hits the same traps.
