#!/usr/bin/env bash
# Dedicated Ubuntu 24.04 OCI pilot VM only. Pass the DNS hostname, no scheme.
set -euo pipefail
umask 077
host=${1:-}
if ! [[ $host =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$ && ${#host} -le 253 ]]; then
  echo 'A valid DNS hostname is required.' >&2
  exit 2
fi
if [[ ${2:-} == --render-only ]]; then
  dir=$(mktemp -d)
  echo "$dir"
else
  [[ $EUID == 0 ]] || { echo 'Run as root on the dedicated VM only.' >&2; exit 1; }
  dir=/etc/meetly-livekit
  install -d -m 700 "$dir"
fi
cd "$dir"
if [[ ! -e livekit.yaml ]]; then
  tmp=$(mktemp)
  trap 'rm -f "$tmp"' EXIT
  key=$(openssl rand -hex 12)
  secret=$(openssl rand -hex 32)
  cat > "$tmp" <<CONFIG
port: 7880
rtc:
  tcp_port: 7881
  udp_port: 7882
  use_external_ip: true
room:
  auto_create: true
  max_participants: 31
  empty_timeout: 120
keys:
  MK$key: "$secret"
CONFIG
  install -m 600 "$tmp" livekit.yaml
fi
cat > Caddyfile <<CONFIG
$host {
  reverse_proxy 127.0.0.1:7880
}
CONFIG
if [[ ${2:-} == --render-only ]]; then exit 0; fi
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y docker.io iptables curl
systemctl enable --now docker
cat > firewall.sh <<'RULES'
#!/bin/bash
set -eu
for tool in iptables ip6tables; do
  rule() { "$tool" -w -C INPUT "$@" 2>/dev/null || "$tool" -w -I INPUT 1 "$@"; }
  rule ! -i lo -p tcp --dport 7880 -j DROP
  rule -p tcp -m multiport --dports 80,443,7881 -j ACCEPT
  rule -p udp --dport 7882 -j ACCEPT
done
RULES
cat > /etc/systemd/system/meetly-firewall.service <<'UNIT'
[Unit]
Description=Meetly media ports
Before=docker.service
After=network.target
[Service]
Type=oneshot
ExecStart=/bin/bash /etc/meetly-livekit/firewall.sh
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable meetly-firewall
systemctl restart meetly-firewall
lk=livekit/livekit-server:v1.14.1
proxy=caddy:2-alpine
docker pull "$lk"
docker pull "$proxy"
docker run --rm -v "$dir/Caddyfile:/etc/caddy/Caddyfile:ro" "$proxy" caddy validate --config /etc/caddy/Caddyfile
for name in meetly-proxy meetly-media; do
  if docker container inspect "$name" >/dev/null 2>&1; then docker rm -f "$name"; fi
done
opts=(--detach --network host --restart unless-stopped --log-opt max-size=10m --log-opt max-file=3)
docker run "${opts[@]}" --name meetly-media -v "$dir/livekit.yaml:/etc/livekit.yaml:ro" "$lk" --config /etc/livekit.yaml
docker run "${opts[@]}" --name meetly-proxy -v "$dir/Caddyfile:/etc/caddy/Caddyfile:ro" -v meetly-certs:/data "$proxy"
curl -fsS --retry 10 --retry-connrefused --retry-delay 2 --max-time 5 http://127.0.0.1:7880/
echo "Check https://$host/ from outside the VM before enabling wss://$host."
