# syntax=docker/dockerfile:1
# The API. Build from the repository root (npm workspaces share one lockfile):
#   docker build -f apps/api/Dockerfile -t payguard-api .

# 1. Compile TypeScript, with dev dependencies
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --workspace @payguard/api --include-workspace-root --ignore-scripts
COPY apps/api/src apps/api/src
COPY apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/
RUN npm run build --workspace @payguard/api

# 2. Production dependencies only: no compiler, test tools or dev types in the image
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
RUN npm ci --workspace @payguard/api --omit=dev --ignore-scripts && npm cache clean --force

# 3. What runs: node, the dependencies and the compiled code, as an unprivileged user
FROM node:24-alpine
ENV NODE_ENV=production PORT=4000
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/apps/api/node_modules* apps/api/node_modules/
COPY apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
USER node
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4000/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]
