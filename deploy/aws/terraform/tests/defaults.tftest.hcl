# Plans and "applies" against mock AWS and Atlas (no accounts, no network, no cost), then
# checks the properties this configuration promises. Run: terraform test

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-south-1a", "ap-south-1b", "ap-south-1c"] }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111122223333" }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-0123456789abcdef0" }
  }
  mock_data "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = {
      arn            = "arn:aws:ecr:ap-south-1:111122223333:repository/payguard-api"
      repository_url = "111122223333.dkr.ecr.ap-south-1.amazonaws.com/payguard-api"
    }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::payguard-deploy", id = "payguard-deploy" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111122223333:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111122223333:role/payguard-github-deploy" }
  }
  mock_resource "aws_instance" {
    # Computed values a mock would otherwise make up; the configuration setting either
    # would override these and fail the checks below
    defaults = { arn = "arn:aws:ec2:ap-south-1:111122223333:instance/i-0abc", id = "i-0abc", key_name = "" }
  }
  mock_resource "aws_eip" {
    defaults = { public_ip = "203.0.113.7" }
  }
  mock_resource "aws_ssm_parameter" {
    defaults = { arn = "arn:aws:ssm:ap-south-1:111122223333:parameter/payguard/config" }
  }
}

mock_provider "mongodbatlas" {
  mock_resource "mongodbatlas_project_ip_access_list" {
    defaults = { cidr_block = "" }
  }
  mock_resource "mongodbatlas_advanced_cluster" {
    defaults = {
      connection_strings = { standard_srv = "mongodb+srv://payguard.abcde.mongodb.net" }
    }
  }
}

mock_provider "random" {}

variables {
  atlas_org_id = "0123456789abcdef01234567"
}

run "secure_by_default" {
  command = apply

  # In from the internet: 80 (redirect, certificates) and 443; no SSH, nothing else
  assert {
    condition     = aws_vpc_security_group_ingress_rule.http.from_port == 80 && aws_vpc_security_group_ingress_rule.http.to_port == 80
    error_message = "Port 80 must be open for Let's Encrypt and the redirect"
  }
  assert {
    condition = alltrue(concat(
      [for r in aws_vpc_security_group_ingress_rule.https : r.from_port == 443 && r.to_port == 443],
      [for r in aws_vpc_security_group_ingress_rule.http3 : r.from_port == 443 && r.ip_protocol == "udp"],
    ))
    error_message = "HTTPS only on 443"
  }

  # The machine: no SSH key, IMDSv2 only and unreachable from containers, encrypted disk
  assert {
    condition     = aws_instance.node.key_name == null || aws_instance.node.key_name == ""
    error_message = "No SSH key: Session Manager only"
  }
  assert {
    condition     = aws_instance.node.metadata_options[0].http_tokens == "required" && aws_instance.node.metadata_options[0].http_put_response_hop_limit == 1
    error_message = "IMDSv2 only, one hop: containers mustn't get the instance's credentials"
  }
  assert {
    condition     = aws_instance.node.root_block_device[0].encrypted
    error_message = "The disk must be encrypted"
  }

  # The database: free, and reachable only from the machine's address
  assert {
    condition     = mongodbatlas_advanced_cluster.this.replication_specs[0].region_configs[0].electable_specs.instance_size == "M0"
    error_message = "The demo uses Atlas's free tier"
  }
  assert {
    condition     = mongodbatlas_project_ip_access_list.node.ip_address == "203.0.113.7" && mongodbatlas_project_ip_access_list.node.cidr_block == ""
    error_message = "Atlas must accept only the machine's Elastic IP"
  }
  assert {
    condition = (length(mongodbatlas_database_user.app.roles) == 1
      && one(mongodbatlas_database_user.app.roles).role_name == "readWrite"
    && one(mongodbatlas_database_user.app.roles).database_name == "payguard")
    error_message = "The app's user may read and write PayGuard's database, nothing else"
  }

  # Secrets: generated, SecureString, and never in state
  assert {
    condition     = alltrue([for p in aws_ssm_parameter.secret : p.type == "SecureString" && p.value_wo_version == 1])
    error_message = "Secrets must be SecureStrings set through write-only arguments"
  }
  assert {
    condition     = mongodbatlas_database_user.app.password == null
    error_message = "The database password must never be in Terraform's state"
  }
  assert {
    condition     = jsondecode(aws_ssm_parameter.config.value).domain == "203.0.113.7.sslip.io" && jsondecode(aws_ssm_parameter.config.value).mongo_host == "payguard.abcde.mongodb.net"
    error_message = "Without a domain, the site is <address>.sslip.io; the database host comes from Atlas"
  }

  # The release bucket: private, encrypted, HTTPS only
  assert {
    condition = (aws_s3_bucket_public_access_block.deploy.block_public_acls
      && aws_s3_bucket_public_access_block.deploy.block_public_policy
      && aws_s3_bucket_public_access_block.deploy.ignore_public_acls
    && aws_s3_bucket_public_access_block.deploy.restrict_public_buckets)
    error_message = "The release bucket must block all public access"
  }
  assert {
    condition     = strcontains(aws_s3_bucket_policy.deploy.policy, "aws:SecureTransport")
    error_message = "The release bucket must refuse plain HTTP"
  }

  # Deploys: only this repository's "aws" environment can assume the role, and it can't
  # read secrets
  assert {
    condition     = jsondecode(aws_iam_role.deploy.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:pranav162074/PayGuard:environment:aws"
    error_message = "Only the aws environment of this repository may deploy"
  }
  assert {
    condition     = !strcontains(aws_iam_role_policy.deploy.policy, "ssm:GetParameter") && !strcontains(aws_iam_role_policy.deploy.policy, "secretsmanager")
    error_message = "The deploy role must not read secrets"
  }
  assert {
    condition     = strcontains(aws_iam_role_policy.node.policy, "parameter/payguard/secrets/") && !strcontains(aws_iam_role_policy.node.policy, "\"ssm:*\"")
    error_message = "The machine reads only its own secrets"
  }
  assert {
    condition     = alltrue([for r in aws_ecr_repository.this : r.image_tag_mutability == "IMMUTABLE"])
    error_message = "Image tags must be immutable: a tag is one build"
  }
}

run "own_domain" {
  command = plan
  variables {
    domain = "payguard.example.com"
  }
  assert {
    condition     = output.dashboard_url == "https://payguard.example.com" && output.checkout_url == "https://pay.payguard.example.com"
    error_message = "The dashboard is the domain; the checkout is pay.<domain>"
  }
}

run "rejects_a_bad_org_id" {
  command = plan
  variables {
    atlas_org_id = "not-an-id"
  }
  expect_failures = [var.atlas_org_id]
}
