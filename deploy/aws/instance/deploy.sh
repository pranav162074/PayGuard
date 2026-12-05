#!/bin/bash
# Deploys one release on the PayGuard machine. GitHub Actions runs it through SSM Run
# Command after pushing the images (.github/workflows/deploy.yml):
#
#   deploy.sh <tag>        the images tagged with that commit
#
# 1. Reads the machine's configuration and secrets from SSM Parameter Store, and writes
#    them to app.env (readable by root only). No secret is in the bundle, the images or git.
# 2. Starts the release with docker compose and waits for every container to be healthy.
# 3. Checks it from outside the containers, over HTTPS, through Caddy: the API's readiness,
#    the dashboard and the checkout. If that fails, puts the previous release back.
set -euo pipefail

TAG=${1:?usage: deploy.sh <tag>}
NAME=${PAYGUARD_NAME:-payguard}
ROOT=${PAYGUARD_ROOT:-/opt/payguard}
HERE=$(cd "$(dirname "$0")" && pwd)
SMOKE_ATTEMPTS=${SMOKE_ATTEMPTS:-30}
SMOKE_DELAY=${SMOKE_DELAY:-5}

log() { echo "[deploy $TAG] $*"; }

config=$(aws ssm get-parameter --name "/$NAME/config" --query Parameter.Value --output text)
read_config() { jq -er ".$1" <<<"$config"; }
REGION=$(read_config region)
DOMAIN=$(read_config domain)
REGISTRY=$(read_config registry)
API_REPO=$(read_config api_repository)
WEB_REPO=$(read_config web_repository)
MONGO_HOST=$(read_config mongo_host)
MONGO_USER=$(read_config mongo_user)
MONGO_DB=$(read_config mongo_database)
export AWS_DEFAULT_REGION=$REGION

# --- Secrets -> app.env ----------------------------------------------------------------
# Every parameter under /<name>/secrets/ becomes a variable; the generated ones (JWT_SECRET,
# WEBHOOK_SECRETS_KEY, METRICS_TOKEN, MONGO_PASSWORD) and any you added with set-secret.sh
# (Razorpay keys, GEMINI_API_KEY)
write_env() {
  local secrets password
  secrets=$(aws ssm get-parameters-by-path --path "/$NAME/secrets/" --with-decryption \
    --recursive --output json)
  password=$(jq -er '.Parameters[] | select(.Name | endswith("/MONGO_PASSWORD")) | .Value' \
    <<<"$secrets")
  umask 077
  {
    echo "# Written by deploy.sh from SSM Parameter Store ($(date -u +%FT%TZ)). Don't edit."
    jq -r '.Parameters[] | (.Name | split("/") | last) as $k
      | select($k != "MONGO_PASSWORD") | "\($k)=\(.Value)"' <<<"$secrets"
    echo "MONGO_URL=mongodb+srv://$MONGO_USER:$password@$MONGO_HOST/$MONGO_DB?retryWrites=true&w=majority&appName=$NAME"
  } >"$1.tmp"
  mv "$1.tmp" "$1"
}

# --- Run a release ------------------------------------------------------------------------
up() {
  local tag=$1 dir=$2
  export API_IMAGE="$API_REPO:$tag" WEB_IMAGE="$WEB_REPO:$tag" DOMAIN
  cp "$ROOT/app.env" "$dir/app.env"
  docker compose --project-name "$NAME" --project-directory "$dir" -f "$dir/compose.yaml" \
    up -d --wait --wait-timeout 180 --remove-orphans
}

smoke() {
  local i
  for ((i = 1; i <= SMOKE_ATTEMPTS; i++)); do
    # The first deploy waits here for Let's Encrypt to issue the certificates
    if curl -fsS --max-time 10 "https://$DOMAIN/health/ready" >/dev/null &&
      curl -fsS --max-time 10 -o /dev/null "https://$DOMAIN/" &&
      curl -fsS --max-time 10 -o /dev/null "https://pay.$DOMAIN/"; then
      return 0
    fi
    sleep "$SMOKE_DELAY"
  done
  return 1
}

mkdir -p "$ROOT"
write_env "$ROOT/app.env"
log "logging in to $REGISTRY"
aws ecr get-login-password | docker login --username AWS --password-stdin "$REGISTRY" >/dev/null

previous=$(cat "$ROOT/current-tag" 2>/dev/null || true)
log "starting (previous: ${previous:-none})"
if up "$TAG" "$HERE" && smoke; then
  echo "$TAG" >"$ROOT/current-tag"
  ln -sfn "$(dirname "$(dirname "$(dirname "$HERE")")")" "$ROOT/current"
  log "live at https://$DOMAIN (checkout: https://pay.$DOMAIN)"
  # Keep the last 3 releases' bundles and drop images nothing uses
  find "$ROOT/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null |
    sort -rn | tail -n +4 | cut -d' ' -f2- | xargs -r rm -rf
  docker image prune -af --filter "until=72h" >/dev/null || true
  exit 0
fi

log "FAILED: the release didn't come up healthy"
docker compose --project-name "$NAME" logs --tail 50 api web || true
if [[ -n $previous && $previous != "$TAG" && -d $ROOT/current/deploy/aws/instance ]]; then
  log "rolling back to $previous"
  up "$previous" "$ROOT/current/deploy/aws/instance" && smoke && log "rolled back to $previous"
fi
exit 1
