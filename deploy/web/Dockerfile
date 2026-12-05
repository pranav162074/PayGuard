# syntax=docker/dockerfile:1
# The dashboard and the hosted checkout, built and served by Caddy, which also terminates
# HTTPS (certificates from Let's Encrypt, renewed by itself) and forwards the API's routes.
# Build from the repository root:
#   docker build -f deploy/web/Dockerfile -t payguard-web .

# 1. Build both apps
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/checkout/package.json apps/checkout/
COPY apps/dashboard/package.json apps/dashboard/
RUN npm ci --workspace @payguard/checkout --workspace @payguard/dashboard \
      --include-workspace-root --ignore-scripts
COPY apps/checkout apps/checkout
COPY apps/dashboard apps/dashboard
RUN npm run build --workspace @payguard/checkout --workspace @payguard/dashboard

# 2. Caddy with the static files: no Node at all in what runs
FROM caddy:2.10-alpine
COPY deploy/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/dashboard/dist /srv/dashboard
COPY --from=build /app/apps/checkout/dist /srv/checkout
RUN caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
