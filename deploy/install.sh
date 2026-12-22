#!/bin/bash
# Ubuntu 22.04/24.04. Запуск из корня проекта:
# sudo CLUSTER_TOKEN=секрет bash deploy/install.sh controller|agent
set -e
ROLE=$1
[[ $ROLE == controller || $ROLE == agent ]] || { echo "роль: controller или agent"; exit 1; }
: "${CLUSTER_TOKEN:?задайте CLUSTER_TOKEN}"
command -v node >/dev/null || { apt-get update; apt-get install -y curl; curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; apt-get install -y nodejs; }
mkdir -p /opt/cluster
cp -r package*.json tsconfig.json src configs /opt/cluster/
cd /opt/cluster && npm ci && npm run build
[ -f .env ] || echo "CLUSTER_TOKEN=$CLUSTER_TOKEN" > .env
chmod 600 .env
cat > /etc/systemd/system/cluster-$ROLE.service <<UNIT
[Unit]
After=network-online.target
[Service]
WorkingDirectory=/opt/cluster
EnvironmentFile=/opt/cluster/.env
ExecStart=$(command -v node) dist/$ROLE.js
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now cluster-$ROLE
