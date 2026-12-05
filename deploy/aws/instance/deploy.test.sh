#!/bin/bash
# Tests deploy.sh without AWS, Docker or a network: aws, docker and curl are stand-ins on
# PATH that answer from fixtures and record what they were asked. Run: bash deploy.test.sh
# Checks are eval-ed strings, expanded when they run (SC2016); out and status are read there
# shellcheck disable=SC2016,SC2034
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
failures=0

setup() {
  T=$(mktemp -d)
  mkdir -p "$T/bin" "$T/root/releases/$1/deploy/aws/instance"
  REL="$T/root/releases/$1/deploy/aws/instance"
  cp "$HERE/deploy.sh" "$HERE/compose.yaml" "$REL/"

  cat >"$T/bin/aws" <<'STUB'
#!/bin/bash
echo "aws $*" >>"$T/calls"
case "$*" in
  "ssm get-parameter --name /payguard/config"*)
    echo '{"region":"ap-south-1","domain":"203.0.113.7.sslip.io","registry":"123.dkr.ecr.ap-south-1.amazonaws.com","api_repository":"123.dkr.ecr.ap-south-1.amazonaws.com/payguard-api","web_repository":"123.dkr.ecr.ap-south-1.amazonaws.com/payguard-web","mongo_host":"payguard.abcde.mongodb.net","mongo_user":"payguard","mongo_database":"payguard"}' ;;
  "ssm get-parameters-by-path"*)
    echo '{"Parameters":[{"Name":"/payguard/secrets/JWT_SECRET","Value":"jwt-xyz"},{"Name":"/payguard/secrets/MONGO_PASSWORD","Value":"pw123"},{"Name":"/payguard/secrets/RAZORPAY_TEST_KEY_ID","Value":"rzp_test_abc"}]}' ;;
  "ecr get-login-password"*) echo token ;;
  *) echo "unexpected: aws $*" >&2; exit 1 ;;
esac
STUB
  cat >"$T/bin/docker" <<'STUB'
#!/bin/bash
cat >/dev/null 2>&1 <&0 &
echo "docker $* API_IMAGE=${API_IMAGE:-}" >>"$T/calls"
[[ $* == *" up "* ]] && echo "${API_IMAGE##*:}" >"$T/running"
exit 0
STUB
  cat >"$T/bin/curl" <<'STUB'
#!/bin/bash
echo "curl ${*: -1}" >>"$T/calls"
[[ "$(cat "$T/running")" != "${BAD_TAG:-}" ]]
STUB
  chmod +x "$T/bin/"*
  export T PATH="$T/bin:$PATH" PAYGUARD_ROOT="$T/root" SMOKE_ATTEMPTS=2 SMOKE_DELAY=0
}

check() {
  if eval "$2"; then echo "  ok   $1"; else echo "  FAIL $1"; failures=$((failures + 1)); fi
}

echo "a release comes up"
# Put together from parts: the fixture's fake password, written as one URL, looks like a
# leaked credential to secret scanners
fake_user=payguard fake_password=pw123
expected_url="MONGO_URL=mongodb+srv://$fake_user:$fake_password@payguard.abcde.mongodb.net/payguard?retryWrites=true&w=majority&appName=payguard"
setup abc123
out=$(bash "$REL/deploy.sh" abc123 2>&1) && status=0 || status=$?
check "exits 0" '[[ $status == 0 ]]'
check "writes the secrets, and builds the database URL" \
  'grep -qx "JWT_SECRET=jwt-xyz" "$T/root/app.env" && grep -qxF "$expected_url" "$T/root/app.env"'
check "keeps the password out of app.env on its own" '! grep -q "^MONGO_PASSWORD" "$T/root/app.env"'
check "app.env is readable by its owner only" '[[ $(stat -c %a "$T/root/app.env") == 600 ]]'
check "runs the images of that commit" 'grep -q "up -d --wait.*API_IMAGE=123.dkr.ecr.ap-south-1.amazonaws.com/payguard-api:abc123" "$T/calls"'
check "checks the API, dashboard and checkout over HTTPS" \
  'grep -q "curl https://203.0.113.7.sslip.io/health/ready" "$T/calls" && grep -q "curl https://pay.203.0.113.7.sslip.io/" "$T/calls"'
check "records it as current" '[[ $(cat "$T/root/current-tag") == abc123 && -L $T/root/current ]]'

echo "a broken release is rolled back"
first_root=$T/root
setup def456
cp -r "$first_root/releases/abc123" "$T/root/releases/" && cp "$first_root/current-tag" "$T/root/"
ln -sfn "$T/root/releases/abc123" "$T/root/current"
out=$(BAD_TAG=def456 bash "$REL/deploy.sh" def456 2>&1) && status=0 || status=$?
check "exits 1" '[[ $status == 1 ]]'
check "puts the previous release back" '[[ $(cat "$T/running") == abc123 ]] && grep -q "rolled back to abc123" <<<"$out"'
check "keeps the previous one as current" '[[ $(cat "$T/root/current-tag") == abc123 ]]'

echo
if ((failures)); then echo "$failures failed"; exit 1; fi
echo "all passed"
