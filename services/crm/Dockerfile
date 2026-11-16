FROM node:24-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@11.25.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY packages/crypto/package.json packages/crypto/
COPY packages/db/package.json packages/db/
COPY packages/parsers/package.json packages/parsers/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/

FROM deps AS build
RUN pnpm install --frozen-lockfile --filter "@crm/web..." --filter agentflux-crm
COPY packages/crypto/src packages/crypto/src
COPY apps/web apps/web
RUN pnpm --filter @crm/web build

FROM deps AS production
RUN pnpm install --frozen-lockfile --prod --filter "@crm/server..."

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=production /app /app
COPY --from=build /app/apps/web/dist /app/web
COPY packages packages
COPY apps/server/src apps/server/src
COPY start.sh /app/start.sh
RUN mkdir /keys && chown node:node /keys
ENV NODE_ENV=production HOST=0.0.0.0 CRM_WEB_DIR=/app/web SERVER_KEYS_FILE=/keys/server.json FIELD_KEY_FILE=/keys/field.key
WORKDIR /app/apps/server
USER node
CMD ["sh", "/app/start.sh"]
