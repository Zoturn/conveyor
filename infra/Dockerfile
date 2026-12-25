# syntax=docker/dockerfile:1

# One build, three images. The API and the worker share every line of this file and
# differ only in the final stage's start command, because they are the same
# codebase deployed as two processes - which is also why they must not share a
# port or a scaling policy.
#
#   docker build -f infra/Dockerfile --target api    -t conveyor-api .
#   docker build -f infra/Dockerfile --target worker  -t conveyor-worker .
#   docker build -f infra/Dockerfile --target migrate -t conveyor-migrate .
#
# The build context is the repository root: the lockfile and both shared packages
# are needed, not just one app's folder.

# Pinned to the exact Node the repository develops against (see .nvmrc and
# package.json engines), so "works locally" and "works in the image" mean the
# same runtime.
FROM node:24.11.1-alpine AS base
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"
# corepack ships with Node and reads `packageManager` from package.json, so the
# image builds with exactly the pnpm version that wrote the lockfile.
RUN corepack enable
WORKDIR /app

# --- dependencies -------------------------------------------------------------
# Only the manifests are copied first, so this layer is reused on every build
# that does not change a dependency. Every workspace manifest has to be present
# or --frozen-lockfile cannot verify the lockfile.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/dashboard/package.json apps/dashboard/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
# The `...` suffix means "and everything these depend on", which is what pulls
# in @conveyor/contracts and @conveyor/db. The dashboard is excluded on purpose:
# Next.js and its toolchain have no business in a server image.
RUN pnpm install --frozen-lockfile --filter "@conveyor/api..." --filter "@conveyor/worker..."

# --- build --------------------------------------------------------------------
FROM deps AS build
COPY tsconfig.base.json turbo.json tsconfig.deliberately-missing.json ./
COPY packages/contracts packages/contracts
COPY packages/db packages/db
COPY apps/api apps/api
COPY apps/worker apps/worker
# pnpm runs these in dependency order, so the shared packages are compiled before
# the apps that import their type declarations.
RUN pnpm --filter "@conveyor/api..." --filter "@conveyor/worker..." run build

# --- runtime dependencies -----------------------------------------------------
# A second install rather than pruning the first: --prod resolves the tree
# without dev dependencies at all, so nothing from the build toolchain can be
# left behind in the image.
FROM base AS prod-deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/dashboard/package.json apps/dashboard/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
RUN pnpm install --prod --frozen-lockfile --filter "@conveyor/api..." --filter "@conveyor/worker..."

# --- runtime ------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production
# Runtime dependencies first (this carries the workspace symlinks), then the
# compiled output over the top. The symlinked @conveyor/* packages resolve to
# the dist directories copied below.
COPY --from=prod-deps /app /app
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
COPY --from=build /app/packages/db/dist packages/db/dist
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist
# The node image ships a non-root `node` user. Nothing here writes to disk, so
# read-only ownership is all that is needed.
USER node

# --- migrations ---------------------------------------------------------------
# A third image, and from the build stage rather than the runtime one, because
# `migrate deploy` needs the Prisma CLI and the migrations directory and neither
# belongs in a long-running server image. It runs once and exits, which is the
# shape a Kubernetes Job wants and the reason the applications do not migrate on
# boot: two replicas starting together would race for the advisory lock, and a
# web process has no business being the authority on the schema.
#
# The working directory is the db package because `prisma7.config.ts` resolves
# its schema path and its `../../.env` relative to the working directory. There
# is no .env in the image; dotenv leaves an already-set variable alone, so
# DATABASE_URL arrives from the environment.
FROM build AS migrate
WORKDIR /app/packages/db
CMD ["pnpm", "exec", "prisma", "migrate", "deploy"]

# --- the two images -----------------------------------------------------------
# Exec form, no shell: the process is PID 1 and receives SIGTERM directly, which
# is what makes graceful shutdown work at all.
FROM runtime AS api
EXPOSE 3000
CMD ["node", "apps/api/dist/main.js"]

FROM runtime AS worker
CMD ["node", "apps/worker/dist/main.js"]
