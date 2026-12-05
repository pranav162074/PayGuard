output "name" {
  value = var.name
}

output "address" {
  description = "The machine's fixed public address. With your own domain, point <domain> and pay.<domain> here."
  value       = aws_eip.node.public_ip
}

output "dashboard_url" {
  value = "https://${local.domain}"
}

output "checkout_url" {
  value = "https://pay.${local.domain}"
}

output "razorpay_webhook_url" {
  description = "Add this in Razorpay's dashboard (Settings → Webhooks), with the secret you set as RAZORPAY_WEBHOOK_SECRET."
  value       = "https://${local.domain}/v1/webhooks/razorpay"
}

output "instance_id" {
  description = "For a shell: aws ssm start-session --target <id>"
  value       = aws_instance.node.id
}

output "github_variables" {
  description = "Add these as repository variables (Settings → Secrets and variables → Actions → Variables). None is secret."
  value = {
    AWS_REGION             = var.region
    AWS_DEPLOY_ROLE_ARN    = aws_iam_role.deploy.arn
    PAYGUARD_API_REPO      = aws_ecr_repository.this["api"].repository_url
    PAYGUARD_WEB_REPO      = aws_ecr_repository.this["web"].repository_url
    PAYGUARD_DEPLOY_BUCKET = aws_s3_bucket.deploy.id
    PAYGUARD_INSTANCE_ID   = aws_instance.node.id
  }
}
