# syntax=docker/dockerfile:1

FROM node:22-slim AS base
WORKDIR /app
RUN npm install -g pnpm@10

FROM base AS builder
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY admin-ui/package.json ./admin-ui/package.json
RUN pnpm install --no-frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
COPY api ./api
COPY cloudrun ./cloudrun
COPY admin-ui ./admin-ui

RUN pnpm --filter vega-api-admin run build
RUN pnpm run build:cloudrun

FROM base AS prod-deps
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY admin-ui/package.json ./admin-ui/package.json
RUN printf "node-linker=hoisted\n" > .npmrc && pnpm --filter vega-api install --prod --no-frozen-lockfile

FROM node:22-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080

COPY --from=prod-deps /app/package.json ./package.json
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/admin-ui/build ./admin-ui/build

USER node
EXPOSE 8080
CMD ["node", "dist/server.mjs"]
