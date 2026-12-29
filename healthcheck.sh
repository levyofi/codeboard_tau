#!/usr/bin/env bash
set -euo pipefail

# Health check & watchdog script for Codeboard Tau
# Checks container health, tests the HTTP endpoint, cleans old temp folders,
# and automatically recovers containers if any service fails.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODEBOARD_DIR="${CODEBOARD_DIR:-$SCRIPT_DIR}"
TIMESTAMP="$(date '+%Y-%m-%d %H:%M:%S')"

cd "$CODEBOARD_DIR"

# 1. Ensure /tmp/projects exists with correct permissions
mkdir -p /tmp/projects
chmod 777 /tmp/projects 2>/dev/null || true

# 2. Cleanup project folders older than 60 minutes (skipping any mounted by active containers) to prevent disk exhaustion
FIND_ARGS=(-mindepth 1 -maxdepth 1 -mmin +60)
RUNNING_CONTAINER_IDS="$(docker ps -q 2>/dev/null || true)"
if [ -n "$RUNNING_CONTAINER_IDS" ]; then
    while IFS= read -r mnt; do
        case "$mnt" in
            /tmp/projects/*)
                FIND_ARGS+=(-not -path "$mnt")
                ;;
        esac
    done < <(docker inspect --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' $RUNNING_CONTAINER_IDS 2>/dev/null || true)
fi
find /tmp/projects "${FIND_ARGS[@]}" -exec rm -rf {} + 2>/dev/null || true

# 3. Cleanup stopped sandbox containers older than 60 minutes to prevent snapshot / disk exhaustion
docker container prune -f --filter "until=1h" 2>/dev/null || true

# Safety threshold: if stopped containers exceed 50, force an immediate prune to prevent buildup
STOPPED_COUNT=$(docker ps -q -f status=exited -f status=created 2>/dev/null | wc -l)
if [ "$STOPPED_COUNT" -gt 50 ]; then
    echo "[$TIMESTAMP] WARNING: $STOPPED_COUNT stopped containers detected. Forcing immediate prune..."
    docker container prune -f 2>/dev/null || true
fi

# 4. Check container states
REQUIRED_SERVICES=("codeboard" "mantra" "kali" "mysql" "mongo" "ollama")
FAILED_SERVICES=()

for svc in "${REQUIRED_SERVICES[@]}"; do
    STATUS=$(docker compose ps "$svc" --format '{{.Status}}' 2>/dev/null || echo "")
    if [[ ! "$STATUS" =~ ^Up ]]; then
        FAILED_SERVICES+=("$svc")
    fi
done

# 5. Check if Codeboard web service is responding
HTTP_OK=false
if docker compose exec -T codeboard wget -q -O /dev/null http://localhost:3000/ 2>/dev/null; then
    HTTP_OK=true
fi

# 6. Recovery if any service is down
if [ ${#FAILED_SERVICES[@]} -gt 0 ] || [ "$HTTP_OK" = false ]; then
    echo "[$TIMESTAMP] WARNING: Codeboard stack issue detected!"
    if [ ${#FAILED_SERVICES[@]} -gt 0 ]; then
        echo "[$TIMESTAMP] Non-running services: ${FAILED_SERVICES[*]}"
    fi
    if [ "$HTTP_OK" = false ]; then
        echo "[$TIMESTAMP] Web endpoint on port 3000 is not responding!"
    fi
    echo "[$TIMESTAMP] Attempting auto-recovery with 'docker compose up -d'..."
    docker compose up -d
    echo "[$TIMESTAMP] Recovery command executed."
else
    echo "[$TIMESTAMP] OK: All services (codeboard, mantra, kali, mysql, mongo, ollama) are healthy."
fi
