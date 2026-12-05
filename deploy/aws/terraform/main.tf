# PayGuard on AWS and MongoDB Atlas, for a demo that costs nothing or close to it:
#
#   - one EC2 machine (free-tier size by default) running docker compose: the API, Redis,
#     and Caddy serving the dashboard and checkout over HTTPS with Let's Encrypt
#   - MongoDB Atlas M0 (free), reachable only from the machine's address
#   - ECR for the images, S3 for release bundles, SSM Parameter Store for configuration and
#     secrets (SecureString; the free standard tier)
#   - a role GitHub Actions assumes through OIDC to deploy, with no stored keys
#
# No secret is in Terraform's state: they're generated as ephemeral values and written only
# to write-only arguments (Atlas and Parameter Store). ../teardown.sh destroys everything.

data "aws_caller_identity" "current" {}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  tags = {
    Project   = var.name
    ManagedBy = "terraform"
    Purpose   = "demo"
  }
  account_id = data.aws_caller_identity.current.account_id
  # Globally unique bucket names without a random provider resource: the account id
  suffix = "${local.account_id}-${var.region}"
  # Your domain, or a free name that resolves to the machine's address (sslip.io), so HTTPS
  # works with no DNS setup at all
  domain = var.domain != "" ? var.domain : "${aws_eip.node.public_ip}.sslip.io"
}
