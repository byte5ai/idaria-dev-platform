# syntax=docker/dockerfile:1.7
# idaria/dev-runner — hardened per-job execution image (epic #470 W1, spec §3).
#
# Runs exactly ONE dev job: the runner shim clones a repo read-only over HTTPS,
# drives the headless Claude CLI, streams events home to the middleware, and
# uploads a diff. The shim holds NO write credential and moves NO ref — the
# middleware applies the reviewed diff server-side (W0 v2 §8).
#
# The image ships NO credentials and NO idaria secrets. Everything a job needs
# arrives per-job at runtime: the job token via env, and the git token via the
# credential helper fetched at use time. Nothing durable is baked in.
#
# Build context is the REPO ROOT (same as the middleware image at ./Dockerfile)
# so the shim workspace package at packages/runner-shim/ can be
# compiled in-image without duplicating its source.

# --- shim build stage -------------------------------------------------------
# The shim is a Node-builtins-only workspace package (packages/runner-shim). It
# has no runtime dependencies at all, so we compile it with tsc and ship the
# emitted dist/ tree — no bundler, and zero runtime dependency surface in the
# final image.
#
# It also declares no devDependencies. That is not an oversight: the root
# manifest owns ONE typescript and ONE @types/node for the whole repo (root
# package.json, "//workspaces"), and inside the workspace the shim compiles
# against the hoisted copy. THERE IS NO WORKSPACE IN THIS STAGE. A bare
# `npm install` on the shim's own package.json therefore installs nothing, and
# `npm run build` dies with `tsc: not found` — exit 127, which is exactly how
# this image failed the first time anyone ever built it (2026-08-21). It had
# been unbuildable since the package was extracted from core, and nothing said
# so, because the workflow was manual and nobody ran it.
#
# So install the toolchain explicitly, reading the versions OUT of the root
# manifest rather than pinning a second copy here. A compiler that can drift
# from the one the repo type-checks with is a silently different artifact.
FROM node:22.23.2-slim AS shim-builder
WORKDIR /build
COPY package.json /build/root-package.json
COPY packages/runner-shim/package.json ./
RUN set -eu; \
    ts="$(node -p "require('/build/root-package.json').devDependencies.typescript")"; \
    types="$(node -p "require('/build/root-package.json').devDependencies['@types/node']")"; \
    echo "shim toolchain: typescript@${ts}, @types/node@${types} (from the root manifest)"; \
    npm install --no-audit --no-fund --no-save "typescript@${ts}" "@types/node@${types}"; \
    npx tsc --version
COPY packages/runner-shim/ ./
RUN npm run build
# Fail HERE, not at container start: a stage that emits no entrypoint produces
# an image whose first job dies on MODULE_NOT_FOUND, in production, with the
# build long since green.
RUN test -f dist/src/index.js

# --- runtime stage ----------------------------------------------------------
FROM node:22.23.2-slim
# Pin the Claude CLI to the SAME version as the middleware Dockerfile (repo-root
# ./Dockerfile ARG CLAUDE_CODE_VERSION). Bump both together — a drift here means
# a dev job runs a different CLI than the rest of the platform.
ARG CLAUDE_CODE_VERSION=2.1.187
# git + ca-certificates: HTTPS-only clone (W1 has NO openssh-client — SSH clone
# is out of scope, spec §3). ripgrep: the CLI's file search. tini: PID 1 that
# reaps the CLI and git children on SIGTERM so a cancelled job leaves no
# zombies. python3/make/g++: node-gyp's compile-from-source fallback for
# native deps (e.g. better-sqlite3) whose prebuild-install step needs a
# github.com -> objects.githubusercontent.com redirect our default-deny egress
# proxy doesn't allowlist (confirmed live, epic #470, 2026-07-29) — building
# from source keeps the egress allowlist tight instead of opening it up for a
# CDN redirect chain. The CLI itself is installed globally at the pinned
# version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates ripgrep tini python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force
# uid 1000 already exists in the node image (the `node` user); `|| true` keeps
# the build idempotent. The container runs by NUMERIC uid:gid regardless, so no
# named user is required.
RUN useradd -u 1000 -m runner || true
# Compiled shim (tsc multi-file ESM, dist/src/*.js). Entrypoint is index.js,
# which self-invokes via its import.meta.url main guard.
COPY --from=shim-builder /build/dist/src /opt/idaria/shim
LABEL org.opencontainers.image.source="https://github.com/byte5ai/idaria-dev-platform" \
      ai.idaria.runner.protocol="1"
# CLI config lands in a writable tmpfs path — the daemon mounts the rootfs
# read-only, so $HOME is not writable; /tmp is the only writable exec surface.
ENV CLAUDE_CONFIG_DIR=/tmp/claude-cli
# The daemon mounts a FRESH named volume at /workspace and runs the container as
# uid 1000 with a read-only rootfs. Docker copies an image directory's contents
# AND its ownership into an empty named volume on first mount — but only if that
# directory is non-empty. Without the marker file the volume comes up root-owned
# and the shim cannot clone into it: every job dies with EACCES on its first
# write. The `.keep` is load-bearing, not decoration.
RUN mkdir -p /workspace && touch /workspace/.keep && chown -R 1000:1000 /workspace
WORKDIR /workspace
USER 1000:1000
# tini reaps the CLI + git; the shim is the single long-lived process per job.
ENTRYPOINT ["tini", "--", "node", "/opt/idaria/shim/index.js"]
