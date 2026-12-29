#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Codeboard - Automated Database Backup & Cloud Upload Script
# Backs up MySQL and MongoDB containers, compresses them, keeps local retention,
# and optionally uploads backups to cloud storage via rclone.
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Load optional overrides from .env (without overriding already-exported env vars)
if [ -f "${SCRIPT_DIR}/.env" ]; then
    while IFS= read -r raw_line || [ -n "$raw_line" ]; do
        line="${raw_line#"${raw_line%%[![:space:]]*}"}"
        line="${line%"${line##*[![:space:]]}"}"
        [ -z "$line" ] && continue
        case "$line" in
            \#*) continue ;;
            *=*)
                key="${line%%=*}"
                val="${line#*=}"
                key="${key%"${key##*[![:space:]]}"}"
                val="${val#"${val%%[![:space:]]*}"}"
                if [ ${#val} -ge 2 ]; then
                    case "$val" in
                        \"*\") val="${val#\"}"; val="${val%\"}" ;;
                        \'*\') val="${val#\'}"; val="${val%\'}" ;;
                    esac
                fi
                if [ -z "${!key+x}" ]; then
                    export "$key=$val"
                fi
                ;;
        esac
    done < "${SCRIPT_DIR}/.env"
fi

# Configurations
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$SCRIPT_DIR")/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
# Set RCLONE_REMOTE in .env (e.g. "gdrive:codeboard_backups" or "s3:mybucket/codeboard") or leave empty to skip cloud upload
RCLONE_REMOTE="${RCLONE_REMOTE:-gdrive:codeboard_tau_backups}"
MYSQL_ROOT_PASSWORD="${MYSQL_ROOT_PASSWORD:-codeboard_root}"

MYSQL_CONTAINER="${MYSQL_CONTAINER:-$(docker compose -f "${SCRIPT_DIR}/docker-compose.yml" ps --format '{{.Name}}' mysql 2>/dev/null | head -n1 || true)}"
MYSQL_CONTAINER="${MYSQL_CONTAINER:-codeboard_tau-mysql-1}"

MONGO_CONTAINER="${MONGO_CONTAINER:-$(docker compose -f "${SCRIPT_DIR}/docker-compose.yml" ps --format '{{.Name}}' mongo 2>/dev/null | head -n1 || true)}"
MONGO_CONTAINER="${MONGO_CONTAINER:-codeboard_tau-mongo-1}"

DATE="$(date '+%Y%m%d_%H%M%S')"
DEST_DIR="${BACKUP_DIR}/${DATE}"
LOG_PREFIX="[Backup $(date '+%Y-%m-%d %H:%M:%S')]"

echo "${LOG_PREFIX} Starting database backup..."

# 1. Ensure backup directory exists
mkdir -p "${DEST_DIR}"

# 2. Check if database containers are running
if ! docker ps --format '{{.Names}}' | grep -q "^${MYSQL_CONTAINER}$"; then
    echo "${LOG_PREFIX} ERROR: MySQL container (${MYSQL_CONTAINER}) is not running!" >&2
    exit 1
fi

if ! docker ps --format '{{.Names}}' | grep -q "^${MONGO_CONTAINER}$"; then
    echo "${LOG_PREFIX} ERROR: MongoDB container (${MONGO_CONTAINER}) is not running!" >&2
    exit 1
fi

# 3. Dump MySQL database
MYSQL_BACKUP_FILE="${DEST_DIR}/mysql_backup_${DATE}.sql.gz"
echo "${LOG_PREFIX} Exporting MySQL databases..."
docker exec -e MYSQL_PWD="${MYSQL_ROOT_PASSWORD}" "${MYSQL_CONTAINER}" mysqldump -u root --all-databases 2>/dev/null | gzip > "${MYSQL_BACKUP_FILE}"

if [ ! -s "${MYSQL_BACKUP_FILE}" ]; then
    echo "${LOG_PREFIX} ERROR: MySQL backup file is empty!" >&2
    exit 1
fi
echo "${LOG_PREFIX} MySQL backup completed: $(du -h "${MYSQL_BACKUP_FILE}" | cut -f1)"

# 4. Dump MongoDB database
MONGO_BACKUP_FILE="${DEST_DIR}/mongo_backup_${DATE}.tar.gz"
echo "${LOG_PREFIX} Exporting MongoDB databases..."
docker exec "${MONGO_CONTAINER}" sh -c 'rm -rf /tmp/dump && mongodump --quiet --out /tmp/dump && tar -czf - -C /tmp dump && rm -rf /tmp/dump' > "${MONGO_BACKUP_FILE}"

if [ ! -s "${MONGO_BACKUP_FILE}" ]; then
    echo "${LOG_PREFIX} ERROR: MongoDB backup file is empty!" >&2
    exit 1
fi
echo "${LOG_PREFIX} MongoDB backup completed: $(du -h "${MONGO_BACKUP_FILE}" | cut -f1)"

# 5. Upload to Cloud using rclone (if configured and installed)
if command -v rclone &>/dev/null && [ -n "${RCLONE_REMOTE}" ]; then
    echo "${LOG_PREFIX} Uploading to cloud storage via rclone (${RCLONE_REMOTE})..."
    if rclone copy "${DEST_DIR}" "${RCLONE_REMOTE}/${DATE}" --progress=false; then
        echo "${LOG_PREFIX} Cloud upload completed successfully."
    else
        echo "${LOG_PREFIX} WARNING: rclone upload encountered an error. Local backup remains safe at ${DEST_DIR}." >&2
    fi
else
    if ! command -v rclone &>/dev/null; then
        echo "${LOG_PREFIX} NOTICE: rclone is not installed. Cloud upload skipped (local backup safe at ${DEST_DIR})."
    elif [ -z "${RCLONE_REMOTE}" ]; then
        echo "${LOG_PREFIX} NOTICE: RCLONE_REMOTE is empty. Cloud upload skipped (local backup safe at ${DEST_DIR})."
    fi
fi

# 6. Retention: Prune local backups older than RETENTION_DAYS
echo "${LOG_PREFIX} Pruning local backups older than ${RETENTION_DAYS} days..."
find "${BACKUP_DIR}" -mindepth 1 -maxdepth 1 -type d -mtime "+${RETENTION_DAYS}" -exec rm -rf {} +
echo "${LOG_PREFIX} Backup routine completed successfully."
