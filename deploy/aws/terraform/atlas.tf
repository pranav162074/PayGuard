# MongoDB Atlas: a free M0 cluster (a three-member replica set, so transactions and change
# streams work, as PayGuard's ledger and analytics need), in its own project. Reachable only
# from the machine's Elastic IP, with a user that can read and write PayGuard's database
# and nothing else. M0's limits (512 MB, 100 operations a second) suit a demo; the load
# test numbers in loadtest/RESULTS.md were measured against a local MongoDB.

resource "mongodbatlas_project" "this" {
  name   = var.name
  org_id = var.atlas_org_id
}

resource "mongodbatlas_advanced_cluster" "this" {
  project_id   = mongodbatlas_project.this.id
  name         = var.name
  cluster_type = "REPLICASET"

  replication_specs = [{
    region_configs = [{
      provider_name         = "TENANT"
      backing_provider_name = "AWS"
      region_name           = var.atlas_region
      priority              = 7
      electable_specs = {
        instance_size = "M0"
      }
    }]
  }]

  # Free clusters can't be backed up or terminated-protected; a demo is destroyed anyway
  termination_protection_enabled = false
}

resource "mongodbatlas_project_ip_access_list" "node" {
  project_id = mongodbatlas_project.this.id
  ip_address = aws_eip.node.public_ip
  comment    = "The PayGuard machine"
}

resource "mongodbatlas_database_user" "app" {
  project_id         = mongodbatlas_project.this.id
  auth_database_name = "admin"
  username           = var.name
  # Write-only: sent to Atlas, never kept in state. The machine reads the same value from
  # Parameter Store (secrets.tf)
  password_wo         = ephemeral.random_password.secret["MONGO_PASSWORD"].result
  password_wo_version = var.secrets_version

  roles {
    role_name     = "readWrite"
    database_name = var.name
  }
  # Only this cluster
  scopes {
    name = mongodbatlas_advanced_cluster.this.name
    type = "CLUSTER"
  }
}

locals {
  # "mongodb+srv://payguard.abcde.mongodb.net" -> the host
  mongo_host = trimprefix(mongodbatlas_advanced_cluster.this.connection_strings.standard_srv, "mongodb+srv://")
}
