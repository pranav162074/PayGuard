variable "region" {
  description = "AWS region. Mumbai by default: closest to Razorpay's customers."
  type        = string
  default     = "ap-south-1"
}

variable "name" {
  description = "Prefix for every resource name, and the Project tag teardown looks for."
  type        = string
  default     = "payguard"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,20}$", var.name))
    error_message = "Lowercase letters, digits and hyphens, 3 to 21 characters."
  }
}

variable "domain" {
  description = <<-EOT
    The dashboard's domain; the checkout is pay.<domain>. Point both A records at the
    `address` output. Empty (the default): <address>.sslip.io, which needs no DNS at all.
  EOT
  type        = string
  default     = ""

  validation {
    condition     = var.domain == "" || can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}$", var.domain))
    error_message = "A domain name such as payguard.example.com, or empty."
  }
}

variable "https_cidrs" {
  description = <<-EOT
    Who may reach the site over HTTPS. Everyone by default: customers pay on the checkout.
    Narrow it (["203.0.113.7/32"]) for a private demo. Port 80 stays open to all, since
    Let's Encrypt checks the domain over it; it only redirects to HTTPS.
  EOT
  type        = list(string)
  default     = ["0.0.0.0/0"]

  validation {
    condition     = length(var.https_cidrs) > 0 && alltrue([for c in var.https_cidrs : can(cidrnetmask(c))])
    error_message = "One or more IPv4 CIDR blocks, such as 203.0.113.7/32."
  }
}

variable "instance_type" {
  description = <<-EOT
    The one machine: API, Redis and Caddy (MongoDB is Atlas). t3.micro (1 GiB, with swap)
    is free-tier eligible and enough for a demo; t3.small for headroom.
  EOT
  type        = string
  default     = "t3.micro"
}

variable "atlas_org_id" {
  description = "Your MongoDB Atlas organization's id (Atlas → Organization Settings)."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{24}$", var.atlas_org_id))
    error_message = "24 hexadecimal characters."
  }
}

variable "atlas_region" {
  description = "Where the free M0 cluster runs, in Atlas's names. Mumbai, next to the machine."
  type        = string
  default     = "AP_SOUTH_1"
}

variable "secrets_version" {
  description = <<-EOT
    Bump to generate new application secrets and a new database password (and deploy
    again). Signed-in users are signed out; webhook signing secrets need the old key, so
    don't rotate WEBHOOK_SECRETS_KEY this way once merchants depend on it.
  EOT
  type        = number
  default     = 1
}

variable "github_repository" {
  description = "The repository whose workflow may deploy (owner/name)."
  type        = string
  default     = "pranav162074/PayGuard"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "owner/name, as on GitHub."
  }
}

variable "github_environment" {
  description = <<-EOT
    The GitHub environment the deploy job runs in. Only a job in this environment can assume
    the deploy role, so its protection rules decide who can deploy.
  EOT
  type        = string
  default     = "aws"
}

variable "create_github_oidc_provider" {
  description = "An AWS account can have one GitHub OIDC provider; set false if yours already has it (from OpsPilot, say)."
  type        = bool
  default     = true
}

variable "budget_email" {
  description = "Sends a warning at 80% of monthly_budget_usd (actual) and 100% (forecast). Empty: no budget."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  type    = number
  default = 10
}
