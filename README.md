# Codeboard Tau

**Note on Origins:** Codeboard Tau is a fork and modernization of the original [Codeboard.io](https://github.com/codeboardio) web-based IDE. This repository modernizes and hardens the platform so universities and institutions can self-host it reliably on modern Linux servers with full Docker containerization, LMS/LTI 1.1 integration, Interactive Python REPL & live debugging, large dataset/image uploads, GPU-accelerated AI tutoring, automated cleanup, backups, and watchdog resilience.

---

## Table of Contents
1. [System Architecture](#system-architecture)
2. [Prerequisites & Sizing](#prerequisites--sizing)
3. [Step-by-Step Installation](#step-by-step-installation)
4. [Institution Customization & Security Hardening](#institution-customization--security-hardening)
5. [Reverse Proxy & HTTPS (Required for LTI)](#reverse-proxy--https-required-for-lti)
6. [Production System Hardening (CRITICAL)](#production-system-hardening-critical)
7. [Watchdog, Backups, Restore & Weekly Reports](#watchdog-backups-restore--weekly-reports)
8. [Verification & Health Checks](#verification--health-checks)
9. [Post-Crash Recovery Runbook](#post-crash-recovery-runbook)
10. [Architecture Modernizations & Technical Notes](#architecture-modernizations--technical-notes)

---

## System Architecture

The platform runs 6 core services via Docker Compose plus ephemeral per-execution sandbox containers:

* **Codeboard (Port 3000):** AngularJS Web IDE & Node.js/Express API, WebSocket proxy to Mantra, LTI 1.1 handler, file upload validator, and AI Tutor service.
* **Mantra (Port 9090):** Execution manager. Spawns ephemeral Docker containers on the host Docker daemon with CPU/memory/PID caps and streams interactive I/O over WebSockets.
* **Kali (Port 9091):** Automated unit-test suite runner (JUnit, Python `unittest`, etc.).
* **MySQL 5.7:** Relational database for users, projects, files (`LONGTEXT`), LTI sessions, roles, and submissions (configured with `--max_allowed_packet=268435456`).
* **MongoDB 2.6:** Document store for user sessions (`codeboardSession`), compiler logs, pageview logs, and AI tutor analytics (`fullstack-dev`).
* **Ollama (Port 11434):** Local LLM server (with optional NVIDIA GPU passthrough) powering the pedagogical AI Tutor.

```
       [ Client Browser / LMS Iframe ]
                      │
               (HTTPS / WSS)
                      │
    [ Reverse Proxy (Cloudflare Tunnel / Nginx) ]
                      │
    ┌─────────────────┴────────────────────────┐
    │                                          │ (Port 3000)
    │                            [ Codeboard Web IDE & API ]
    │                                          │
    │           ┌───────────────┬──────────────┼────────────────┐
    ▼           ▼               ▼              ▼                ▼
 [ Mantra ]  [ Kali ]     [ MySQL 5.7 ]  [ MongoDB 2.6 ]   [ Ollama LLM ]
 (Run/REPL) (Unit Tests)  (Data/LTI/Subs)(Sessions/Logs)  (qwen2.5-coder /
    │           │                                           aya-expanse)
    └─────┬─────┘
          ▼
    Docker Socket
          ▼
   [ cobo/python ]  (512 MB cap, read-only rootfs, 0.5 CPU)
   [ cobo/gcc    ]
   [ cobo/java8-junit4 ]
```

---

## Prerequisites & Sizing

### 1. Hardware & OS
* **OS:** Ubuntu 20.04 / 22.04 / 24.04 LTS (or Debian-based Linux), **x86_64 (`amd64`)** architecture (note: `kali/Dockerfile` bundles the `x86_64` static Docker client binary).
* **RAM:** Minimum **8 GB** (**16 GB+** recommended when running local Ollama models alongside student sandboxes).
* **Disk Space:** At least **35–40 GB** free recommended (sandbox images ~4 GB, service images ~5 GB, Ollama image + models ~10–19 GB, plus databases and backups).
* **GPU (Recommended for AI Tutor):** NVIDIA GPU with host NVIDIA drivers and NVIDIA Container Toolkit. *(See [CPU-Only / No-GPU Setup](#step-4-optional-cpu-only-ollama-setup-if-no-nvidia-gpu) if deploying without an NVIDIA GPU.)*

### 2. Required Host Packages
Install Docker Engine, Docker Compose V2, `curl`, `git`, `jq`, and `python3` (used by `weekly_report.py`):
```bash
sudo apt update && sudo apt install -y curl git jq python3

# Install Docker Engine & Compose V2
curl -fsSL https://get.docker.com | sh

# Add your user to the docker group (avoid needing sudo for docker commands)
sudo usermod -aG docker $USER
newgrp docker
```

If using an NVIDIA GPU with Ollama, install NVIDIA Container Toolkit:
```bash
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

---

## Step-by-Step Installation

> Choose an installation directory (for example `/opt/codeboard_tau`). All host scripts (`healthcheck.sh`, `backup_databases.sh`, `weekly_report.py`) auto-detect their installation directory.

### Step 1: Clone the Repository & Prepare Sandbox Directory
```bash
sudo mkdir -p /opt/codeboard_tau
sudo chown "$USER":"$USER" /opt/codeboard_tau
git clone https://github.com/levyofi/codeboard_tau.git /opt/codeboard_tau
cd /opt/codeboard_tau

# Create the shared ephemeral project directory with full access for sandbox containers
mkdir -p /tmp/projects
chmod 777 /tmp/projects
```

### Step 2: Create External Docker Volume for Ollama
`docker-compose.yml` declares `ollama_data` as an `external: true` volume so downloaded LLM weights survive stack rebuilds/redeployments:
```bash
docker volume create ollama_data
```

### Step 3: Configure Environment Variables (`.env`)
Copy `.env.example` to `.env` and fill in your institution's settings:
```bash
cp .env.example .env
nano .env
```
Key settings in `.env`:
* `PORT`: Host port mapped to Codeboard (default `3000`).
* `WS_HOSTNAME`: Leave empty to auto-detect `wss://` / `ws://` from the browser's current origin, or set explicitly (e.g. `wss://codeboard.example.edu`).
* `MYSQL_ROOT_PASSWORD`: Change from `codeboard_root` **before** the very first `docker compose up`.
* `MAX_PROJECT_FILE_UPLOAD_MB`: Max upload size for `.csv`, `.txt`, `.png`, `.jpg` files (default `45`).
* `DOCKER_MEMORY_LIMIT_MB`: Per-container RAM cap for student execution sandboxes (default `512`).
* `AI_PROVIDER`, `OLLAMA_HOST`, `OLLAMA_PORT`, `AI_MODEL`, `AI_HEBREW_MODEL`: AI Tutor configuration (defaults: `ollama`, `codeboard-ollama`, `11434`, `qwen2.5-coder:7b`, `aya-expanse:8b`). If your institution does not need Hebrew chat support, set `AI_HEBREW_MODEL=qwen2.5-coder:7b` to avoid downloading a second model.
* `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME`, `BREVO_REPLY_TO`: Brevo transactional email API credentials for password resets and weekly reports. *(Alternatively, `codeboard/lib/services/mailSrv.js` supports Nodemailer SMTP via `EMAIL_SERVICE`, `EMAIL_USER`, `EMAIL_PASSWORD`.)*
* `BACKUP_DIR`, `RETENTION_DAYS`, `RCLONE_REMOTE`, `REPORT_RECIPIENT`, `REPORT_SITE_NAME`, `REPORT_SITE_DOMAIN`: Used by `backup_databases.sh` and `weekly_report.py`.

### Step 4 (Optional): CPU-Only Ollama Setup (If No NVIDIA GPU)
`docker-compose.yml` reserves NVIDIA GPUs for the `ollama` container by default. If your server does **not** have an NVIDIA GPU, `docker compose up` will fail on `ollama` unless you remove the GPU reservation.

Edit `docker-compose.yml` and remove (or comment out) lines 88–94 under `ollama`:
```yaml
    # Remove this block on CPU-only servers:
    deploy:
      resources:
        reservations:
          devices:
            - driver: nvidia
              count: all
              capabilities: [gpu]
```
*(Alternatively, if using an external Ollama server on another GPU machine, set `OLLAMA_HOST` and `OLLAMA_PORT` in `.env` and remove/disable the local `ollama` service.)*

### Step 5: Build Execution Sandbox Images (CRITICAL — Before Starting Stack)
Mantra and Kali spawn isolated containers on the host Docker daemon using pre-built sandbox images. **Build these before starting the Compose stack** so Mantra's Docker event monitor does not interfere during the build:
```bash
cd codeboard_docker
chmod +x build_all_docker.sh
./build_all_docker.sh
cd ..
```
This builds:
* `cobo/ubuntu`: Base Ubuntu 14.04 execution image.
* `cobo/gcc`: C / C++ (`gcc`, `g++`, `build-essential`).
* `cobo/java8-junit4`: OpenJDK 7 + JUnit 4 runner.
* `cobo/python`: Ubuntu 22.04 with Python 3, NumPy, SciPy, Pandas, Pillow (`PIL`), Matplotlib, and `plotsforcodeboard` for inline HTML plot rendering.

*(Optional: `codeboard_docker/docker_build_files/` also contains `haskell.docker` and `haskell-hspec.docker` if you teach Haskell.)*

### Step 6: Review Institution Customization (Domain, Secrets & Branding)
Before launching in production, review [Institution Customization & Security Hardening](#institution-customization--security-hardening) below — especially replacing the default `SESSION_SECRET`, MySQL app password, and hardcoded `codeboard.lifetau.cc` domain references used in password-reset links and UI snippets.

### Step 7: Start the Compose Stack
Build and start all 6 services in detached mode (the first build takes several minutes while installing Node 6, npm, Bower, and `socat`):
```bash
docker compose up -d --build
```
Monitor initial startup:
```bash
docker compose logs -f codeboard
```
On first boot, `codeboard` automatically:
1. Creates all MySQL tables via `sequelize.sync({force: false})`.
2. Upgrades text/LTI columns (`LONGTEXT` for 45 MB+ files, wider `LtiSessions` columns).
3. Seeds the 8 language template projects (`C`, `C++`, `Haskell`, `Haskell-HSpec`, `Java`, `Java-JUnit`, `Python`, `Python-UnitTest`).

> **Why `NODE_ENV=development` is set in `docker-compose.yml`:** This is intentional. `codeboard/lib/config/env/development.js` configures the internal Docker Compose service hostnames (`mysql`, `mongo`, `mantra`, `kali`), triggers automatic schema/template initialization on a fresh database, and serves the Angular frontend without requiring a separate Grunt dist build.

### Step 8: Pull Ollama AI Models
Pull the primary coding/pedagogical model into the `ollama` container:
```bash
docker compose exec -T ollama ollama pull qwen2.5-coder:7b
```
If your institution uses Hebrew AI Tutor chat (keeping `AI_HEBREW_MODEL=aya-expanse:8b` in `.env`), also pull:
```bash
docker compose exec -T ollama ollama pull aya-expanse:8b
```

### Step 9: Create First Instructor Account & Configure LTI
1. Open `https://<your-domain>` (or `http://localhost:3000`) and go to **`/signup`** to create your first instructor account.
2. Create courses/projects via the web UI, or bulk-import exported Codeboard project archives from the CLI:
   ```bash
   docker compose exec -T codeboard node scripts/import_projects.js --username <instructor_username> --zip /app/<archive.zip>
   ```
3. **LTI 1.1 Integration (Campus IL / edX / Moodle):**
   * In a project's **Settings** page, enable LTI, set an **LTI Key** and **LTI Secret**, and copy the LTI launch URL:
     `https://<your-domain>/lti/projects/<projectId>`
   * Configure your LMS to send an LTI 1.1 `POST` launch to that URL (direct `GET` visits return `405 LTI Launch Required`).

---

## Institution Customization & Security Hardening

Because this repository originated at Tel Aviv University (`codeboard.lifetau.cc`), several files inside `codeboard/` and `kali/` still reference TAU defaults. Update the following before opening your instance to students:

### 1. Security Credentials (Strongly Recommended)
* **Session Secret:** Change `sessionSettings.secret` in [`codeboard/lib/config/env/all.js`](codeboard/lib/config/env/all.js).
* **Database Passwords:** Change `MYSQL_ROOT_PASSWORD` in `.env` **before** initial startup. If you also change `MYSQL_DATABASE`, `MYSQL_USER`, or `MYSQL_PASSWORD` in `docker-compose.yml`, update [`codeboard/lib/config/env/development.js`](codeboard/lib/config/env/development.js) to match (and recreate `mysql_data` if already initialized).

### 2. Domain & URLs (`codeboard.lifetau.cc`)
Update `https://codeboard.lifetau.cc` to your institution's public HTTPS URL in:
* [`codeboard/lib/controllers/authenticationCtrl.js`](codeboard/lib/controllers/authenticationCtrl.js) — **Critical:** sets the base URL inside password-reset emails (`resetUrl`).
* [`codeboard/lib/services/submissionSrv.js`](codeboard/lib/services/submissionSrv.js) — submission API URLs and CSV export fallback origin.
* [`codeboard/lib/controllers/projectCtrl.js`](codeboard/lib/controllers/projectCtrl.js) — LTI HTTPS check & CSV export fallback origin.
* [`codeboard/lib/controllers/supportCtrl.js`](codeboard/lib/controllers/supportCtrl.js) — LTI debug HTTPS check.
* [`codeboard/lib/config/env/production.js`](codeboard/lib/config/env/production.js) — fallback `wsHostname`.
* Frontend display templates/prompts:
  * `codeboard/app/views/partials/projectSettings.html`
  * `codeboard/app/views/partials/projectSummary.html`
  * `codeboard/app/views/partials/userProjects.html`
  * `codeboard/app/views/partials/supportLtiDebug.html`
  * `codeboard/app/scripts/controllers/ide.js` (re-authentication dialog prompt)

### 3. Institution Branding & Support Emails
* UI titles & footers: `codeboard/app/views/index.html`, `navbar.html`, `main.html`, `401.html`, `404.html`, `ide.html`, `passwordReset.html`, `userSettings.html`, and `codeboard/app/views/partials/legal/*.html`.
* Fallback email addresses: `codeboard/lib/config/env/all.js`, `codeboard/lib/services/mailSrv.js`, `codeboard/lib/services/ltiSrv.js`, and `kali/server/util.js`.

You can locate all remaining occurrences quickly with:
```bash
grep -rn "lifetau" codeboard/ kali/
```

---

## Reverse Proxy & HTTPS (Required for LTI)

LTI 1.1 launches embed Codeboard inside an LMS `<iframe>`. `codeboard/server.js` removes `X-Frame-Options`, sets `Content-Security-Policy: frame-ancestors *`, and appends `SameSite=None; Secure` to session cookies — so modern browsers **require HTTPS** for LTI sessions to work.

### Option A: Cloudflare Tunnel (`cloudflared`)
Point your Cloudflare Tunnel ingress hostname (e.g. `codeboard.example.edu`) to `http://localhost:3000`, then enable the service:
```bash
# Follow Cloudflare Zero Trust dashboard instructions to install cloudflared and its service token
sudo systemctl enable cloudflared.service
sudo systemctl restart cloudflared.service
```

### Option B: Nginx Reverse Proxy (with SSL / Let's Encrypt)
Ensure your Nginx `location /` block includes WebSocket forwarding, `X-Forwarded-Proto`, large body limits (for 45 MB file uploads), and long read timeouts (for 2-hour Lecture/Interactive sessions and AI Tutor calls):
```nginx
server {
    listen 443 ssl http2;
    server_name codeboard.example.edu;

    # ssl_certificate / ssl_certificate_key ...

    client_max_body_size 100M;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 7200s;
        proxy_send_timeout 7200s;
    }
}
```
> **Firewall note:** Only expose ports `80`/`443` publicly via your reverse proxy. Keep direct access to ports `3000`, `9090`, `9091`, and `11434` restricted (`ufw` / security group), as Mantra (`9090`), Kali (`9091`), and Ollama (`11434`) have no built-in authentication.

---

## Production System Hardening (CRITICAL)

To prevent boot hangs, orphaned containers, and disk exhaustion after heavy usage or power interruptions, apply the following configurations:

### 1. Prevent Docker Boot Hangs (`TimeoutStartSec=120s`)
By default, Docker's systemd unit uses `TimeoutStartSec=0` (no limit). If containerd needs to replay journals or scan snapshots after an unclean shutdown, systemd can hang boot indefinitely (`A start job is running for Docker ... (no limit)`).

Apply the repository's drop-in override:
```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
sudo cp systemd/docker.service.d/override.conf /etc/systemd/system/docker.service.d/override.conf
sudo systemctl daemon-reload
```
Verify the timeout is active:
```bash
systemctl show -p TimeoutStartUSec docker.service
# Expected output: TimeoutStartUSec=2min
```

### 2. Configure Systemd Autostart (`codeboard.service`)
Install `codeboard.service` with `WorkingDirectory` updated to your current installation directory so Codeboard starts automatically on boot and shuts down gracefully:
```bash
sed "s|/home/ofir/tau/codeboard_tau|$(pwd)|g" codeboard.service | sudo tee /etc/systemd/system/codeboard.service > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable codeboard.service
```

---

## Watchdog, Backups, Restore & Weekly Reports

### 1. Configure Crontab
Edit your user crontab (`crontab -e`), replacing `/opt/codeboard_tau` with your actual installation path:
```cron
# 1. Healthcheck watchdog & recovery (runs every 5 minutes)
*/5 * * * * /opt/codeboard_tau/healthcheck.sh >> /tmp/codeboard_health.log 2>&1

# 2. Hourly stopped sandbox container prune (fallback)
0 * * * * docker container prune -f --filter "until=1h" >/dev/null 2>&1

# 3. Nightly database backup (runs at 2:00 AM)
0 2 * * * /opt/codeboard_tau/backup_databases.sh >> /tmp/codeboard_backup.log 2>&1

# 4. Optional: Weekly usage & AI analytics email report (Mondays at 8:00 AM)
0 8 * * 1 /usr/bin/python3 /opt/codeboard_tau/weekly_report.py >> /tmp/codeboard_weekly_report.log 2>&1
```

### 2. What `healthcheck.sh` Does
1. Verifies `/tmp/projects` exists with `chmod 777`.
2. Deletes temp project directories older than 60 minutes (while skipping directories currently bind-mounted by active containers).
3. Prunes exited containers older than 1 hour.
4. **Emergency High-Watermark Guard:** If exited/created containers exceed 50, forces an immediate prune.
5. Verifies all 6 services (`codeboard`, `mantra`, `kali`, `mysql`, `mongo`, `ollama`) are `Up`.
6. Pings `http://localhost:3000/` inside the `codeboard` container; triggers auto-recovery (`docker compose up -d`) if down.

### 3. Database Backups & Disaster Recovery Restore
`backup_databases.sh` dumps both MySQL (`--all-databases`) and MongoDB (`mongodump`) into `${BACKUP_DIR}/<timestamp>/`, prunes backups older than `RETENTION_DAYS`, and optionally uploads to cloud storage via `rclone` when `RCLONE_REMOTE` is configured in `.env`.

To **restore** from a backup on a fresh or recovered server:
```bash
# Ensure stack is running (or start mysql & mongo first: docker compose up -d mysql mongo)
BACKUP_TS="20261229_020001"
BACKUP_ROOT="../backups/${BACKUP_TS}"

# 1. Restore MySQL (use your configured MYSQL_ROOT_PASSWORD from .env)
gunzip -c "${BACKUP_ROOT}/mysql_backup_${BACKUP_TS}.sql.gz" | \
  docker compose exec -T -e MYSQL_PWD=codeboard_root mysql mysql -u root

# 2. Restore MongoDB
docker compose exec -T mongo sh -c 'rm -rf /tmp/restore && mkdir -p /tmp/restore'
docker compose cp "${BACKUP_ROOT}/mongo_backup_${BACKUP_TS}.tar.gz" mongo:/tmp/restore.tar.gz
docker compose exec -T mongo sh -c 'tar -xzf /tmp/restore.tar.gz -C /tmp/restore && mongorestore --drop /tmp/restore/dump && rm -rf /tmp/restore /tmp/restore.tar.gz'

# 3. Restart app container so schemas/sessions reattach cleanly
docker compose restart codeboard
```

### 4. Weekly Usage & AI Analytics Report (`weekly_report.py`)
`weekly_report.py` queries MySQL and MongoDB and sends an HTML + plain-text summary of active users, LTI launches, code runs by language, submissions, and AI Tutor usage via Brevo.

Test without sending email:
```bash
python3 weekly_report.py --dry-run --days 7
```
Send manually to a specific address:
```bash
python3 weekly_report.py --to admin@example.edu
```

---

## Verification & Health Checks

### 1. Test Stack Health
```bash
./healthcheck.sh
# Expected output: [...] OK: All services (codeboard, mantra, kali, mysql, mongo, ollama) are healthy.
```

### 2. Verify Databases & Ollama
```bash
# MySQL: Check tables and record counts
docker compose exec -T mysql mysql -ucodeboard -pcodeboard_pass codeboard -e "SELECT count(*) FROM Users; SELECT count(*) FROM Projects;"

# MongoDB: Check session store & logs
docker compose exec -T mongo mongo codeboardSession --quiet --eval "print('sessions:', db.sessions.count());"
docker compose exec -T mongo mongo fullstack-dev --quiet --eval "print('compilerlogs:', db.compilerlogs.count(), 'aitutorlogs:', db.aitutorlogs.count());"

# Ollama: Verify downloaded models
docker compose exec -T ollama ollama list
```

### 3. Test Python Sandbox & Plot Rendering
```bash
docker run --rm -v "$(pwd)":/workspace -w /workspace cobo/python python3 test_plotsforcodeboard.py
```
Should print `All tests passed successfully! Output is ready for Codeboard HTML console.` along with valid Base64 PNG `<img>` tags.

### 4. Run Codeboard Standalone Unit Tests
```bash
docker compose exec -T codeboard node test_file_upload_validation.js
docker compose exec -T codeboard node test_mysql_long_packet_patch.js
docker compose exec -T codeboard node test_detect_pass_stubs.js
```

---

## Post-Crash Recovery Runbook

If the server loses power or restarts abruptly, use this runbook to verify and recover the system:

1. **Verify Filesystem & Disks**:
   ```bash
   sudo smartctl -H /dev/sda
   ```
2. **Check Container Status**:
   ```bash
   docker ps -a
   ```
3. **Database Journal Recovery**:
   MongoDB and MySQL automatically replay journals on startup. Confirm completion:
   ```bash
   docker compose logs --tail=40 mongo
   docker compose logs --tail=40 mysql
   ```
4. **Restart Web App (If it started before DB recovery completed)**:
   ```bash
   docker compose restart codeboard
   ```
5. **Clean Orphaned Directories Safely**:
   If large orphaned containerd directories or thousands of dead container files ever need removal, run with idle I/O priority to avoid locking the host:
   ```bash
   ionice -c3 nice -n 19 rm -rf /path/to/target.old
   ```

---

## Architecture Modernizations & Technical Notes

To run this legacy platform (originally created 2015–2016) reliably on modern Linux with modern teaching workflows, several key upgrades were engineered:

1. **Socat Docker Socket Proxying:** Mantra and Kali originally reached out to Boot2Docker via raw TCP on port 2375. A lightweight `socat` proxy in `mantra` bridges TCP calls to `/var/run/docker.sock` without exposing the socket publicly.
2. **WebSocket Binary Frame Decoding:** Modern Docker Engine streams execution output as binary frames. The Angular frontend (`websocketSrv.js`) decodes binary frames via `FileReader` instead of displaying `[object Blob]`.
3. **Resilient Event Stream Watchdog:** Mantra's `monitorEvents` reconnects indefinitely with capped backoff, preventing dropped event connections from stranding containers in `Exited` status.
4. **Kali Cleanup Traps:** Kali's execution script (`docker-run-timeout.sh`) uses bash traps (`trap 'docker rm -f "$cont" &> /dev/null' EXIT INT TERM`) ensuring test containers are removed even on timeouts or kills.
5. **Modernized Python Sandbox & Interactive Modes:** `cobo/python` runs Ubuntu 22.04 with Python 3, NumPy, SciPy, Pandas, Pillow, Matplotlib, and `plotsforcodeboard.py`. Supports regular runs (`cobo_watch.py`), interactive breakpoint debugging (`cobo_debug.py`), and a persistent Interactive Python REPL / line-by-line execution engine (`cobo_interactive.py`) with DataFrame HTML rendering and 2-hour Lecture/Interactive session timeouts.
6. **Large Data/Image Uploads & MySQL Long-Packet Fix:** Supports validated `.csv`, `.txt`, `.png`, and `.jpg` uploads up to 45 MB (`fileValidationSrv.js`, `LONGTEXT` columns, `--max_allowed_packet=268435456`, 250 MB body limits, streaming FNV-1a project hashing in `projectFactory.js`, and `mysqlLongPacketPatch.js` fixing a >16 MB multi-packet buffer corruption bug in `mysql@2.3.2`).
7. **AI Tutor with Bilingual Support:** Local LLM integration via Ollama (`qwen2.5-coder:7b` for code/pedagogy, `aya-expanse:8b` for Hebrew chat with RTL UI support) with sandbox-verified hint ladders, AST stub guards, and MongoDB analytics.
