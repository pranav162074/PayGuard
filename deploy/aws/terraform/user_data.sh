#!/bin/bash
# First boot of the PayGuard machine (Amazon Linux 2023): Docker with Compose, and swap so a
# 1 GiB machine survives a build-free deploy's peak. Everything else arrives with each
# release bundle, so changing how PayGuard runs never needs a new machine.
set -euo pipefail
exec > >(tee -a /var/log/payguard-bootstrap.log) 2>&1

dnf install -y --setopt=install_weak_deps=False docker jq tar

# The Compose plugin isn't packaged for Amazon Linux; pinned, from Docker's releases
COMPOSE_VERSION=v2.40.3
mkdir -p /usr/local/lib/docker/cli-plugins
curl -fsSL -o /usr/local/lib/docker/cli-plugins/docker-compose \
  "https://github.com/docker/compose/releases/download/$COMPOSE_VERSION/docker-compose-linux-$(uname -m)"
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

systemctl enable --now docker

if [[ ! -f /swapfile ]]; then
  dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  echo "/swapfile swap swap defaults 0 0" >>/etc/fstab
fi

mkdir -p /opt/payguard/releases
chmod 700 /opt/payguard
echo "PayGuard machine ready"
