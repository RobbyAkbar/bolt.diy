#!/usr/bin/env bash
# Compare sandbox start, `npm install` and Vite start-up between two daemons/runtimes (median of N runs).
# Usage: bench-sandbox.sh <docker-socket> [runtime] [runs]
set -euo pipefail
SOCK=$1 RUNTIME=${2:-} RUNS=${3:-3}
export DOCKER_HOST=unix://$SOCK
RT=${RUNTIME:+--runtime $RUNTIME}
DNS=${RUNTIME:+--dns 8.8.8.8}
NET=bolt-bench-$$
docker network create "$NET" >/dev/null
trap 'docker rm -f bolt-bench-c >/dev/null 2>&1 || true; docker network rm "$NET" >/dev/null 2>&1 || true' EXIT

median() { sort -n | awk '{a[NR]=$1} END {print a[int((NR+1)/2)]}'; }
now() { date +%s.%N; }

boot=() install=() vite=()
for _ in $(seq "$RUNS"); do
  t0=$(now)
  docker run -d --name bolt-bench-c $RT --cpus 1 --memory 1536m --network "$NET" bolt-sandbox:latest sleep infinity >/dev/null
  docker exec bolt-bench-c true
  t1=$(now)
  if [ -n "$RUNTIME" ]; then docker exec bolt-bench-c sh -c 'printf "nameserver 8.8.8.8\n" > /etc/resolv.conf'; fi
  docker exec -w /home/project bolt-bench-c sh -c 'npm init -y >/dev/null && npm install --no-audit --no-fund --silent vite@5 @vitejs/plugin-react@4 react@18 react-dom@18 >/dev/null'
  t2=$(now)
  docker exec -d -w /home/project bolt-bench-c npx vite --port 5173 --host 0.0.0.0
  until docker exec bolt-bench-c sh -c 'grep -q ":1435 .* 0A" /proc/net/tcp /proc/net/tcp6' 2>/dev/null; do sleep 0.2; done
  t3=$(now)
  boot+=("$(echo "$t1 - $t0" | bc)") install+=("$(echo "$t2 - $t1" | bc)") vite+=("$(echo "$t3 - $t2" | bc)")
  docker rm -f bolt-bench-c >/dev/null
done
printf '%s runtime=%s  boot=%.1fs  npm-install=%.1fs  vite-listen=%.1fs  (median of %s)\n' "$SOCK" "${RUNTIME:-default}" \
  "$(printf '%s\n' "${boot[@]}" | median)" "$(printf '%s\n' "${install[@]}" | median)" "$(printf '%s\n' "${vite[@]}" | median)" "$RUNS"
