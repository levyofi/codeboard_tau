# Codeboard Tau

**Note on Origins:** Codeboard Tau is a fork and modernization of the original [Codeboard.io](https://github.com/codeboardio) project, which was an excellent open-source web-based IDE that is now approaching retirement. This repository rescues and upgrades that system so it can continue to be self-hosted in modern environments.

Codeboard Tau is a fully containerized, modernized version of the legacy Codeboard IDE system. It relies heavily on Docker to isolate services and safely run execution sandboxes for user-submitted code.

## System Architecture
* **Codeboard (Frontend & Core API):** Serves the main IDE interface and handles user accounts/projects.
* **Mantra (Execution Manager):** Receives code from the IDE, creates secure Docker containers (sandboxes) on the fly, runs the code, and streams the output back via WebSockets.
* **Kali (Testing Manager):** Manages running automated test suites for user code.
* **MongoDB & MySQL:** Databases used for user data, sessions, and project states.

---

## Installation & Deployment Guide

To deploy this system to a new server (or set it up locally), you only need **Docker** and **Docker Compose (V2)** installed on your machine. No local Node.js or database dependencies are required.

### 1. Build the Execution Sandboxes (CRITICAL)
Codeboard requires language-specific execution sandboxes (like Python or Java) to safely run user code. These images are custom and must be built on the host machine before the main application starts.

1. Navigate to the docker build folder:
   ```bash
   cd codeboard_docker
   ```
2. Make the script executable and run it to build all required images:
   ```bash
   chmod +x build_all_docker.sh
   sudo ./build_all_docker.sh
   ```
*(This may take a few minutes as it pulls down base images like Ubuntu and installs the necessary compilers).*

### 2. Configure the WebSocket Endpoint (Automatic)
When a user clicks "Run", real-time execution output streams via WebSockets.

Codeboard automatically detects and routes WebSockets through the main server port (3000) using the client browser's origin:
- **Tunnels / HTTPS:** Automatically uses `wss://<your-domain>/containers/...` (port 443).
- **Localhost / HTTP:** Automatically uses `ws://localhost:3000/containers/...` (proxied to Mantra).

No manual configuration is required out of the box. However, if you wish to explicitly override the WebSocket endpoint hostname, you can set the `WS_HOSTNAME` environment variable (e.g. `WS_HOSTNAME=wss://codeboard.lifetau.cc`).

### 3. Launch the Stack
Return to the root directory (where `docker-compose.yml` is located) and boot the entire system using Docker Compose.

```bash
cd ..
docker compose up -d --build
```

This command will:
1. Build the Node.js containers for Codeboard, Mantra, and Kali.
2. Download MongoDB and MySQL.
3. Link the internal networks and shared directories (like `/tmp/projects`).
4. Start the system in the background.

### 4. Access the App
Once the containers are running, you can access the IDE by visiting:
**`http://localhost:3000`** (or your server's public IP on port 3000).

You can register a new user account directly on the homepage and start creating projects immediately.

---

## Development Notes
* **Container Bind Mounts:** The `docker-compose.yml` is configured to map `/tmp/projects` across both the host and the `mantra` container. This ensures that when Mantra creates an execution sandbox on the host's Docker socket, the sandbox can successfully locate the user's code files on disk.
* **Database Persistence:** The `docker-compose.yml` mounts local volumes for both `mysql_data` and `mongo_data` so your projects and accounts survive container restarts.

---

## What We Changed to Make it Work
The original Codeboard system was built around 2015-2016 for older versions of Node.js, Boot2Docker, and legacy MongoDB. To bring this system back to life in a modern context, the following deep modifications were made:

1. **Dockerized Microservices:** Created custom `Dockerfile`s for `codeboard`, `mantra`, and `kali` to freeze them onto `node:6`, ensuring legacy dependencies run flawlessly without host machine version conflicts.
2. **Docker Socket Proxying (Socat):** The `mantra` and `kali` execution services were hardcoded to reach out to Boot2Docker via raw TCP (like `192.168.x.x`). We injected a lightweight `socat` proxy into their containers to translate those hardcoded TCP calls seamlessly to the host's `/var/run/docker.sock`, allowing sandboxes to be spawned securely using modern Docker Engine.
3. **Volume Path Alignment:** Fixed a critical bug where sandboxes would boot up empty. Docker-out-of-Docker execution meant the sandboxes mounted volumes from the host's perspective, not Mantra's. We added shared `/tmp/projects` mounts via `docker-compose.yml` and environment variables (`MANTRA_PATH` and `KALI_PATH`) so paths align perfectly across all layers.
4. **WebSocket Stream Decoding:** Modern Docker Engine APIs stream execution outputs as binary `Blob` frames instead of plain text. The legacy Angular frontend was failing with `[object Blob]`. We patched `websocketSrv.js` to intercept Blob traffic and decode it dynamically using a `FileReader`.
5. **Dependency Pinning:** Pinned notoriously breaking nested packages like `busboy` and `tough-cookie` to ES5-compatible versions to prevent Node 6 startup crashes and syntax errors.
6. **Relaxed Filename Restrictions:** Updated the Angular form validations in `ideNodeActionCtrl.js` to allow creating files without extensions (e.g., `Makefile`, `Dockerfile`, or scripts). 
7. **Database Upgrades:** Updated `docker-compose.yml` to use `mongo:3.2` and modern MySQL images with strict configuration flags to appease legacy ORMs.
