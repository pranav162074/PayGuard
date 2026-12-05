#!/bin/bash
# Sets one of PayGuard's secrets in SSM Parameter Store (SecureString), reading the value
# from the terminal so it's never in your shell history, on a command line or in git. The
# next deploy puts it in the API's environment.
#
#   deploy/aws/set-secret.sh RAZORPAY_TEST_KEY_ID       Razorpay test mode (both needed)
#   deploy/aws/set-secret.sh RAZORPAY_TEST_KEY_SECRET
#   deploy/aws/set-secret.sh RAZORPAY_WEBHOOK_SECRET    the secret you gave Razorpay's webhook
#   deploy/aws/set-secret.sh GEMINI_API_KEY             then AI_PROVIDER=gemini to turn AI on
#   deploy/aws/set-secret.sh AI_PROVIDER
set -euo pipefail

key=${1:?usage: set-secret.sh NAME}
case $key in
  RAZORPAY_TEST_KEY_ID | RAZORPAY_TEST_KEY_SECRET | RAZORPAY_LIVE_KEY_ID | \
    RAZORPAY_LIVE_KEY_SECRET | RAZORPAY_WEBHOOK_SECRET | GEMINI_API_KEY | AI_PROVIDER) ;;
  *)
    echo "Unknown secret: $key (the generated ones are rotated with secrets_version)" >&2
    exit 2
    ;;
esac

TF_DIR=$(cd "$(dirname "$0")/terraform" && pwd)
name=$(terraform -chdir="$TF_DIR" output -raw name)
region=$(terraform -chdir="$TF_DIR" output -json github_variables | jq -r .AWS_REGION)

read -r -s -p "$key: " value
echo
[[ -n $value ]] || { echo "Empty; nothing changed." >&2; exit 1; }

# The value goes to the CLI through a file readable only by you, not as an argument
umask 077
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
jq -n --arg n "/$name/secrets/$key" --arg v "$value" \
  '{Name: $n, Value: $v, Type: "SecureString", Overwrite: true}' >"$tmp"
aws ssm put-parameter --region "$region" --cli-input-json "file://$tmp" >/dev/null
echo "$key set. Deploy again (Actions → Deploy → Run workflow) to use it."
