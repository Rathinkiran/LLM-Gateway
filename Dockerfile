# One file for everything: the targets are "gateway", "fake-provider" and "playground".
FROM node:24-alpine AS base
RUN npm install --global pnpm@12.15.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/gateway/package.json apps/gateway/
COPY apps/fake-provider/package.json apps/fake-provider/

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY apps apps
RUN pnpm build

FROM base AS gateway-packages
RUN pnpm install --frozen-lockfile --prod --filter gateway

FROM base AS fake-provider-packages
RUN pnpm install --frozen-lockfile --prod --filter fake-provider

FROM node:24-alpine AS runtime
ENV NODE_ENV=production

FROM runtime AS gateway
COPY --from=gateway-packages /app /app
COPY --from=build /app/apps/gateway/dist /app/apps/gateway/dist
WORKDIR /app/apps/gateway
USER node
CMD ["node", "dist/main.js"]

FROM runtime AS fake-provider
COPY --from=fake-provider-packages /app /app
COPY --from=build /app/apps/fake-provider/dist /app/apps/fake-provider/dist
WORKDIR /app/apps/fake-provider
USER node
CMD ["node", "dist/main.js"]

FROM runtime AS playground
COPY demo/playground /app
WORKDIR /app
USER node
CMD ["node", "server.ts"]
