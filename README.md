# Codeboard Tau

**Note on Origins:** Codeboard Tau is a fork and modernization of the original [Codeboard.io](https://github.com/codeboardio) project, which was an excellent open-source web-based IDE. This repository modernizes and hardens the architecture so it can be self-hosted securely and reliably on modern Linux operating systems with full Docker containerization, GPU-accelerated AI tutoring, automated cleanup, and watchdog resilience.

---

## Table of Contents
1. [System Architecture](#system-architecture)
2. [Prerequisites](#prerequisites)
3. [Step-by-Step Installation](#step-by-step-installation)
4. [Production System Hardening (CRITICAL)](#production-system-hardening-critical)
5. [Watchdog & Automated Maintenance](#watchdog--automated-maintenance)
6. [Verification & Health Checks](#verification--health-checks)
7. [Post-Crash Recovery Runbook](#post-crash-recovery-runbook)
8. [Architecture Modernizations & Technical Notes](#architecture-modernizations--technical-notes)

---

## System Architecture

The system consists of 6 core services running via Docker Compose:

* **Codeboard (Port 3000):** Frontend Angular IDE & core Node.js Express API.
* **Mantra (Port 9090):** Execution manager. Creates ephemeral Docker containers on the host Docker daemon, runs student code with CPU/memory caps, and streams output via WebSockets.
* **Kali (Port 9091):** Automated test suite runner (JUnit, unittest, etc.).
* **MySQL 5.7:** Relational database for user accounts, project metadata, roles, and project ownerships.
* **MongoDB 2.6:** Document store for user sessions, compiler logs, and AI tutor analytics.
* **Ollama (Port 11434):** Local LLM server with NVIDIA GPU passthrough for the interactive pedagogical AI tutor.

```
       [ Client Browser ]
               │
        (HTTPS / WSS)
               │
    [ Cloudflare Tunnel / Reverse Proxy ]
               │
    ┌──────────┴─────────────────────────┐
    │                                    │ (Port 3000)
    │                       [ Codeboard Web IDE ]
    │                                    │
    │           ┌────────────────────────┼────────────────────────┐
    ▼           ▼                        ▼                        ▼
 [ Mantra ]  [ Kali ]             [ MySQL 5.7 ]             [ MongoDB 2.6 ]
 (Run Code) (Unit Tests)         (Users / Roles)           (Sessions / Logs)
    │           │                        ▲
    └─────┬─────┘                        │
          ▼                       [ Ollama LLM ]
   Docker Socket                   (qwen2.5-coder)
          ▼
   [ cobo/python ]
   [ cobo/gcc    ]   (Ephemeral Sandboxes: Memory/CPU capped)
   [ cobo/java8  ]
```

---

## Prerequisites

### 1. Hardware & OS
* **OS:** Ubuntu 20.04 / 22.04 LTS (or Debian-based Linux).
* **RAM:** Minimum 8 GB recommended (16 GB+ recommended when running Ollama models).
* **GPU (Optional):** NVIDIA GPU with current NVIDIA drivers and NVIDIA Container Toolkit (for local Ollama inference acceleration).

### 2. Software Packages
Install Docker Engine and Docker Compose V2:
```bash
sudo apt update && sudo apt install -y curl git jq

# Install Docker Engine & Compose
curl -fsSL https://get.docker.com | sh

# Add your user to the docker group (avoid needing sudo for docker commands)
sudo usermod -aG docker $USER
newgrp docker
```

If using GPU with Ollama, ensure NVIDIA Container Toolkit is installed:
```bash
sudo apt-get install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

---

## Step-by-Step Installation

### Step 1: Clone the Repository & Configure Permissions
```bash
git clone https://github.com/tau-courses/codeboard_tau.git /home/ofir/tau/codeboard_tau
cd /home/ofir/tau/codeboard_tau

# Create the shared sandbox directory with full access
mkdir -p /tmp/projects
chmod 777 /tmp/projects
```

### Step 2: Create External Docker Volumes
The compose file declares `ollama_data` as an external volume to protect models across stack redeployments:
```bash
docker volume create ollama_data
```

### Step 3: Configure Environment Variables
Copy `.env.example` to `.env` and fill in necessary keys (e.g. Brevo email API keys for password resets):
```bash
cp .env.example .env
nano .env
```

### Step 4: Build Execution Sandbox Images (CRITICAL)
Mantra and Kali spawn isolated containers on the host Docker daemon using pre-built sandbox images. **These must be built before starting the application**:
```bash
cd codeboard_docker
chmod +x build_all_docker.sh
./build_all_docker.sh
cd ..
```
This builds:
* `cobo/ubuntu`: Base execution image.
* `cobo/gcc`: C / C++ build tools.
* `cobo/java8-junit4`: Java 8 and JUnit 4 runner.
* `cobo/python`: Ubuntu 22.04 with Python 3, NumPy, SciPy, Pandas, PIL, Matplotlib, and `plotsforcodeboard`.

### Step 5: Start the Compose Stack
Build and start all services in detached mode:
```bash
docker compose up -d --build
```

### Step 6: Pull Ollama Model (AI Tutor)
If using the AI pedagogical tutor, pull the recommended model into the `ollama` container:
```bash
docker compose exec -T ollama ollama pull qwen2.5-coder:7b
```

---

## Production System Hardening (CRITICAL)

To prevent system hangs, boot stalls, and disk exhaustion during continuous operation or after power cuts, apply the following hardening configurations:

### 1. Prevent Docker Boot Hangs (`TimeoutStartSec=120s`)
By default, Docker's systemd unit uses `TimeoutStartSec=0` (no timeout). If containerd needs to replay journals or scan snapshots after an unclean shutdown, systemd can hang boot indefinitely (`A start job is running for Docker ... (no limit)`).

Apply the repository's drop-in override:
```bash
sudo mkdir -p /etc/systemd/system/docker.service.d
sudo cp /home/ofir/tau/codeboard_tau/systemd/docker.service.d/override.conf /etc/systemd/system/docker.service.d/override.conf
sudo systemctl daemon-reload
```
Verify the timeout is active:
```bash
systemctl show -p TimeoutStartUSec docker.service
# Expected output: TimeoutStartUSec=2min
```

### 2. Configure Systemd Autostart (`codeboard.service`)
Install the provided systemd service so Codeboard automatically launches on system boot and performs graceful shutdowns:
```bash
sudo cp /home/ofir/tau/codeboard_tau/codeboard.service /etc/systemd/system/codeboard.service
sudo systemctl daemon-reload
sudo systemctl enable codeboard.service
```

### 3. Public Domain & SSL (Cloudflare Tunnel)
If using Cloudflare Tunnel (`cloudflared`):
```bash
# Follow Cloudflare dashboard instructions to install /usr/bin/cloudflared and token
sudo systemctl enable cloudflared.service
sudo systemctl restart cloudflared.service
```

---

## Watchdog & Automated Maintenance

Mantra and Kali create ephemeral containers for every user execution. Even though application-level event listeners automatically remove containers upon exit, automated background maintenance ensures stopped containers never accumulate.

### Configure Crontab
Edit the user crontab (`crontab -e`):
```cron
# 1. Healthcheck watchdog & recovery (runs every 5 minutes)
*/5 * * * * /home/ofir/tau/codeboard_tau/healthcheck.sh >> /tmp/codeboard_health.log 2>&1

# 2. Hourly stopped sandbox container prune (fallback)
0 * * * * docker container prune -f --filter "until=1h" >/dev/null 2>&1

# 3. Nightly database backup (runs at 2:00 AM)
0 2 * * * /home/ofir/tau/codeboard_tau/backup_databases.sh >> /tmp/codeboard_backup.log 2>&1
```

### What `healthcheck.sh` Does:
1. Verifies `/tmp/projects` exists with `chmod 777`.
2. Deletes temp project directories older than 60 minutes.
3. Prunes exited containers older than 1 hour.
4. **Emergency High-Watermark Guard:** If exited/created containers exceed 50, forces an immediate prune.
5. Verifies all 6 containers (`codeboard`, `mantra`, `kali`, `mysql`, `mongo`, `ollama`) are `Up`.
6. Pings the web HTTP endpoint on port 3000; triggers auto-recovery (`docker compose up -d`) if down.

---

## Verification & Health Checks

### 1. Test Stack Health
```bash
./healthcheck.sh
# Expected output: [OK: All services (codeboard, mantra, kali, mysql, mongo, ollama) are healthy.]
```

### 2. Verify Databases & Data
```bash
# MySQL: Check tables and record counts
docker compose exec -T mysql mysql -ucodeboard -pcodeboard_pass codeboard -e "SELECT count(*) FROM Users; SELECT count(*) FROM Projects;"

# MongoDB: Check active collections and sessions
docker compose exec -T mongo mongo codeboardSession --eval "print('sessions:', db.sessions.count());"

# Ollama: Verify model loaded and GPU detected
docker compose exec -T ollama ollama list
```

### 3. Test Code Execution & Visualizations
Test the sandbox runtime and Tau Matplotlib/PIL output hooks:
```bash
docker run --rm -v $(pwd):/workspace -w /workspace cobo/python python3 test_plotsforcodeboard.py
```
Should print `All tests passed successfully! Output is ready for Codeboard HTML console.` along with valid Base64 PNG tags.

---

## Post-Crash Recovery Runbook

If the server loses power or restarts abruptly, use this runbook to safely verify and recover the system:

1. **Verify Filesystem & Disks**:
   ```bash
   sudo smartctl -H /dev/sda
   ```
2. **Check Container Status**:
   ```bash
   docker ps -a
   ```
3. **Database Journal Recovery**:
   * MongoDB and MySQL automatically replay journals on startup.
   * Check logs to confirm completion:
     ```bash
     docker compose logs --tail=40 mongo
     docker compose logs --tail=40 mysql
     ```
4. **Restart Web App (If it started before DB recovery completed)**:
   ```bash
   docker compose restart codeboard
   ```
5. **Clean Orphaned Inodes Safely**:
   If an old containerd database or thousands of dead containers ever need removal, always run with idle I/O priority to avoid locking the system:
   ```bash
   ionice -c3 nice -n 19 rm -rf /path/to/target.old
   ```

---

## Architecture Modernizations & Technical Notes

To allow this legacy system (originally created 2015-2016) to run reliably on modern Linux systems, key upgrades were engineered:

1. **Socat Docker Socket Proxying:** Mantra and Kali originally reached out to Boot2Docker via raw TCP on port 2375. A lightweight `socat` proxy in each container bridges TCP calls to `/var/run/docker.sock` without exposing the socket publicly.
2. **WebSocket Binary Frame Decoding:** Modern Docker Engine streams execution output as binary frames. Legacy Angular frontend was updated in `websocketSrv.js` to decode binary frames via `FileReader` instead of displaying `[object Blob]`.
3. **Resilient Event Stream Watchdog:** Mantra's `monitorEvents` was rewritten to reconnect indefinitely with capped backoff, preventing dropped event connections from stranding containers in `Exited` status.
4. **Kali Cleanup Traps:** Kali's execution script (`docker-run-timeout.sh`) uses bash traps (`trap 'docker rm -f "$cont" &> /dev/null' EXIT INT TERM`) guaranteeing sandbox containers are removed even on timeouts or process kills.
5. **Modernized Python Sandbox:** Updated `cobo/python` to Ubuntu 22.04 with Python 3, NumPy, SciPy, Pandas, PIL, Matplotlib, and injected `plotsforcodeboard.py` for Tau recitation support.
