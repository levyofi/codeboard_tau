# Codeboard Tau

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

### 2. Configure the WebSocket Endpoint
When a user clicks "Run", the Codeboard frontend tells their browser to establish a direct WebSocket connection with the Mantra service (running on port 9090) to stream the real-time execution output. 

You must configure Codeboard so it knows your server's domain or public IP.

1. Open `codeboard/lib/config/env/all.js`.
2. Locate the `codeboard: { wsHostname: 'ws://localhost:9090' }` section.
3. Replace `localhost` with your actual domain or IP address if you are hosting remotely (e.g., `ws://codeboard.mycompany.com:9090`).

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
