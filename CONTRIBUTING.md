# Contributing

## Setup

Node 22 (`nvm use 22.22.3`), then:

```bash
npm ci
```

`@idaria/plugin-api` comes from npm, pinned exactly in
`packages/plugin/package.json` (ADR 0405). That version is also the lower bound
of `compat.core` in `packages/plugin/manifest.yaml`; `npm run package` fails if
they differ, so raise both together.

### Where a kernel checkout is still needed — `IDARIA_CORE_DIR`

Not for building. Two things read files of [byte5ai/idaria][idaria] that are not
part of the SDK (default `../odoo-bot`):

| Consumer | Uses it for |
|---|---|
| `packages/plugin/scripts/codegen-migrations.mjs` | reading the kernel's `.sql` originals |
| `packages/plugin/test/_helpers/coreSchema.ts` | the kernel's base migrations, for the pg suites |

[idaria]: https://github.com/byte5ai/idaria

## Before opening a PR

```bash
npm run typecheck && npm run build && npm test && npm run package -w packages/plugin
```

All four must pass. CI runs exactly these, plus a standalone `npm run check:lock`
before it installs — see [Versioning](#versioning).

### Running the Postgres suites

About a third of the suite needs a real database and **skips loudly** without one
(issue #572 — a skipped suite must never read as a passing one). Start the CI
recipe container and point the suites at it:

```bash
docker run -d --name idaria-devplatform-pgtest -p 55438:5432 \
  -e POSTGRES_USER=test -e POSTGRES_PASSWORD=test -e POSTGRES_DB=test \
  pgvector/pgvector:pg16

export GRAPH_PG_TEST_URL=postgres://test:test@127.0.0.1:55438/test
export IDARIA_CORE_DIR=../odoo-bot     # core's base migrations 0001-0021
npm test
```

The plugin's schema builds on the kernel's, so the bootstrap applies the kernel's base
migrations first and then this package's nine — from the **shipped `.js`
artifacts**, so a pg suite exercises what the ZIP contains rather than the `.sql`
they were generated from.

With a database configured the runner switches to `--test-concurrency=1`.
Several suites drive a real `DevJobWorker` claim loop, and in parallel they claim
each other's jobs and report defects that exist in neither. Serial is the fix;
the pure run stays parallel.

## Migrations

`migrations/*.js` are **generated** — do not edit them. The ZIP extension
allowlist has no `.sql` (`implementation.md` B4), so a distributed plugin
structurally cannot ship one; the codegen is D6's answer.

```bash
IDARIA_CORE_DIR=../odoo-bot npm run codegen:migrations
```

Filenames are preserved (`.sql` → `.js`) because the ledger is keyed by filename
and C11 seeds this plugin's ledger from the kernel's donor rows by that key. The SQL
inside is byte-identical, and `test/migrationSql.test.ts` proves it against
`migrations/checksums.json` — hashing what the migration passes to
`client.query`, not the file, so an escaping bug cannot hide behind a
symmetrical un-escape in the test.

A migration with no kernel original (from `0031` on) is written by hand as a
`.js` of the same shape: one idempotent statement that guards what it changes.
List it in `OWN_MIGRATIONS` of `test/migrationSql.test.ts`. It gets no checksum
and no ledger witness, because the kernel never ran it.

## Documentation

Four documents are administrator-facing, and two of them ship to people who never see
this repository. Keep them in step:

| File | Audience | Ships in the ZIP |
|---|---|---|
| `packages/plugin/manifest.yaml` → `setup.guide` | Whoever browses the store or runs the install wizard | **yes**, and it is the only administrator text the idaria Hub renders |
| `packages/plugin/README.md` | Whoever unzips the artifact | **yes** |
| `docs/OPERATOR-GUIDE.md` | Whoever runs it in production | no — linked from both |
| `README.md` | Whoever builds or contributes | no |

Two rules that are easy to get wrong:

- **The idaria Hub strips every manifest block it does not name**, including
  `optional_requires` and *all comments*. Anything an administrator must know before
  installing has to live in `identity.description`, `setup.fields` or
  `setup.guide` — see the header comment in `manifest.yaml` for the kept/stripped
  list with `idaria-hub` file:line references.
- **`setup.fields` `label` and `help` are `{ en, de }` maps.** The kernel normalises
  them through `manifestLocalized.normalizeLocalized` (byte5ai/idaria#602). A
  bare string is tolerated and read as English; adding a field with an
  English-only label is how the German install wizard ends up half-translated.

Changing anything an administrator does — a new permission, a new required grant, a
changed default, a capability moving between `requires` and `optional_requires`
— means updating `setup.guide` in **both locales** and the administrator guide in the
same PR.

## Conventions

- **Issues and PRs in English.** Code comments too.
- **Conventional commits:** `feat:`, `fix:`, `refactor:`, `docs:`, `test:`,
  `chore:`, `perf:`, `ci:`.
- **No `Co-Authored-By` trailer** unless the commit genuinely had a co-author.
- **TypeScript, ESM, `strict`.** No new runtime dependencies without a reason in
  the PR body — this plugin resolves everything it can through host-provided
  peers.
- **Tests assert the built artifact**, not the source, wherever the host loads
  the built artifact. `dist/plugin.js` is what ships.

## Versioning

The version lives in **three** files: `packages/plugin/package.json`,
`packages/plugin/manifest.yaml` and the root `package-lock.json`. The idaria Hub reads
the manifest. `npm run package` aborts on drift between any of them, and on drift
between `identity.id` and the package name — do not work around the guard, fix
the version. CI runs the lockfile half of that check on its own, before `npm ci`.

The lockfile is the one you have to edit **by hand**:

```jsonc
// package-lock.json, under "packages"
"packages/plugin": { "version": "0.3.4", ... }
```

Edit the field by hand: `npm ci` needs no regeneration after that, because the
dependency tree does not move when a member version does, which is exactly why
the drift went unnoticed for three releases ([#16][issue16]).

## Publishing

Before publishing to the idaria Hub, read the live `registry/index.json` and check that
the version it serves descends from what you are about to push. A higher version
number is not proof of newer content; the idaria Hub has served a build that `main` did
not contain. Never blind-overwrite an existing version — download the live ZIP
and diff it first.

## Scope

This repository receives the Dev Platform extraction described in
[epic byte5ai/idaria#470][epic]. Changes that are not part of that extraction, or
not part of making this repo a working plugin, belong in the idaria repo instead.

[epic]: https://github.com/byte5ai/idaria/issues/470
[issue16]: https://github.com/byte5ai/idaria-dev-platform/issues/16
