# Peta-Core Deployment Guide

Welcome to Peta Core! This guide will help you quickly deploy the Peta-Core service.

## 📋 Table of Contents

- [System Overview](#system-overview)
- [Quick Start](#quick-start)
- [Requirements](#requirements)
- [Deployment Steps](#deployment-steps)
- [Configuration](#configuration)
- [Usage Guide](#usage-guide)
- [Cloudflared Configuration](#cloudflared-configuration)
- [FAQ](#faq)
- [Troubleshooting](#troubleshooting)

## 🎯 System Overview

Peta Core is an enterprise-grade **MCP (Model Context Protocol) proxy server** that provides a unified authentication, authorization, and session management layer for AI applications.

### Key Features

- ✅ Transparent MCP protocol proxy with support for multiple downstream servers
- ✅ Complete authentication system (JWT + OAuth 2.0)
- ✅ Rate limiting and IP whitelist protection
- ✅ Event persistence storage with Last-Event-ID reconnection support
- ✅ Socket.IO real-time communication
- ✅ Configuration encryption
- ✅ Dual logging system (Pino operational logs + database audit logs)
- ✅ Request ID mapping to prevent multi-client conflicts
- ✅ Reverse request routing
- ✅ One-click Docker deployment

## 🚀 Quick Start

### One-Click Deployment

Use the automated deployment script to complete all configuration and startup with one command:

```bash
# Download the deployment script
curl -O https://raw.githubusercontent.com/dunialabs/peta-core/main/docs/docker-deploy.sh
chmod +x docker-deploy.sh

# Run the deployment script
./docker-deploy.sh
```

The script will automatically:
1. Check Docker environment
2. Generate `JWT_SECRET`, a database password, and a random `PETA_CLOUDFLARED_CREDENTIALS_KEY` unless one is supplied in the environment. If supplied, keep passing it to Compose on every deployment. The installer leaves its `.env` entry empty.
3. Create a private deployment directory and atomically publish `.env` with mode `0600`
4. Validate separately provisioned Peta Auth runtime-secret files when Peta Auth is enabled
5. Start all services (PostgreSQL + peta-core + optional peta-auth + Cloudflared)
6. Wait for health checks to pass
7. Display access information

The installer defaults to Core without `peta-auth`, so it does not require Auth
secret files. Enable Auth only after provisioning them:

```bash
PETA_AUTH_AUTOSTART=true ./docker-deploy.sh
```

When Peta Auth is enabled, provision its runtime secrets separately before the
script starts services. Do not generate, paste, or print these values through
`.env`, shell history, logs, or source control:

- `peta_auth_master_key`: raw 32-byte key.
- `peta_auth_client_secrets_json`: encrypted JSON from the Peta Auth provisioning flow.

Store them at the protected paths configured by
`PETA_AUTH_MASTER_KEY_SOURCE` and `PETA_AUTH_CLIENT_SECRETS_SOURCE`
(defaults: `./secrets/peta_auth_master_key` and
`./secrets/peta_auth_client_secrets.json`, resolved from the directory where
you run `docker-deploy.sh`). Both sources must be regular, current-user-owned
files (not symbolic links) with owner-only permissions, such as mode `0400` or
`0600`; the JSON file must be non-empty. Each source file's immediate parent must be a
current-user-owned, non-symlink directory without group/other write permission;
higher ancestors are not constrained, so separately provisioned absolute paths
remain supported. The files
are mounted only into `peta-auth` as read-only Compose
secrets at `/run/secrets/peta_auth_master_key` and
`/run/secrets/peta_auth_client_secrets_json`.

### Manual Deployment

If you prefer manual deployment, please refer to the [Deployment Steps](#deployment-steps) section.

## 💻 Requirements

### System Requirements

- **Operating System**: Linux / macOS / Windows (with Docker support)
- **CPU**: 2 cores or more
- **Memory**: 4GB RAM or more
- **Disk**: 10GB available space

### Software Requirements

- **Docker**: 20.10 or higher
- **Docker Compose**: 2.0 or higher

### Port Requirements

Ensure the following ports are not in use:

- `3002` - Peta-Core API service
- `5434` - PostgreSQL database (default, customizable)

## 📦 Deployment Steps

### Option 1: Using Automated Script (Recommended)

```bash
# 1. Download the deployment script
curl -O https://raw.githubusercontent.com/dunialabs/peta-core/main/docs/docker-deploy.sh
chmod +x docker-deploy.sh

# 2. Run the deployment script
./docker-deploy.sh

# 3. Wait for deployment to complete and view access information
```

### Option 2: Manual Deployment

#### 1. Create Deployment Directory

```bash
umask 077
mkdir -m 0700 peta-core-deployment
cd peta-core-deployment
mkdir -m 0700 cloudflared
```

#### 2. Create docker-compose.yml File

```yaml
services:
  # PostgreSQL for peta-core
  postgres:
    image: postgres:16-alpine
    container_name: peta-core-postgres
    restart: unless-stopped
    environment:
      POSTGRES_USER: ${DB_USER}
      POSTGRES_PASSWORD: ${DB_PASSWORD}
      POSTGRES_DB: ${DB_NAME}
    ports:
      - '${DB_PORT}:5432'
    volumes:
      - postgres_peta_core:/var/lib/postgresql/data
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U ${DB_USER} -d ${DB_NAME}']
      interval: 10s
      timeout: 5s
      retries: 5
    networks:
      - peta-network

  # Peta Auth Service (used by peta-core)
  peta-auth:
    image: bcdunia/peta-auth:${PETA_AUTH_VERSION:-1.3.0}
    container_name: peta-auth
    restart: unless-stopped
    profiles: [auth]
    # Optional: required only when using Peta-managed OAuth credentials
    # Keep Auth private on the Compose network; do not publish host port 7788.
    environment:
      PETA_AUTH_MASTER_KEY_FILE: /run/secrets/peta_auth_master_key
      PETA_AUTH_CLIENT_SECRETS_FILE: /run/secrets/peta_auth_client_secrets_json
    secrets:
      - peta_auth_master_key
      - peta_auth_client_secrets_json
    networks:
      - peta-network
    volumes:
      - peta-auth-data:/data
    healthcheck:
      test: ['CMD', '/usr/bin/bash', '-c', 'exec 3<>/dev/tcp/localhost/7788 || exit 1; printf "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n" >&3; response=""; while IFS= read -r -t 2 line <&3; do response+="$$line"; done; [[ "$$response" == *"\"ok\":true"* ]]']
      interval: 10s
      timeout: 5s
      retries: 5
      start_period: 20s

  # Peta Core Service (MCP Gateway)
  peta-core:
    image: bcdunia/peta-core:${PETA_VERSION:-1.3.0}
    container_name: peta-core
    restart: unless-stopped
    user: root  # Root permission required to access Docker socket
    depends_on:
      postgres:
        condition: service_healthy
    environment:
      NODE_ENV: ${NODE_ENV}
      DATABASE_URL: ${DATABASE_URL}
      BACKEND_PORT: ${BACKEND_PORT}
      JWT_SECRET: ${JWT_SECRET}
      PETA_CLOUDFLARED_CREDENTIALS_KEY: ${PETA_CLOUDFLARED_CREDENTIALS_KEY}
      PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS: ${PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS:-}
      LOG_LEVEL: ${LOG_LEVEL}
      LOG_PRETTY: ${LOG_PRETTY}
      CLOUDFLARED_CONTAINER_NAME: ${CLOUDFLARED_CONTAINER_NAME}
      PETA_AUTH_AUTOSTART: ${PETA_AUTH_AUTOSTART}
      PETA_CORE_IN_DOCKER: "true"
      SKILLS_DIR: /data/skills
      # Skip database container startup (database is started via docker-compose)
      SKIP_DB_CONTAINER_START: "true"
    ports:
      - '${BACKEND_PORT}:${BACKEND_PORT}'
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock  # Mount Docker socket for starting downstream MCP service containers
      - ./cloudflared:/app/cloudflared  # Shared cloudflared configuration directory
      - ./skills:/data/skills  # Skills storage directory (enables auto host-path detection for child containers)
    networks:
      - peta-network
    healthcheck:
      test: ['CMD-SHELL', 'curl -f http://localhost:$BACKEND_PORT/health']
      interval: 30s
      timeout: 10s
      retries: 3
      start_period: 40s

  # Cloudflared Service
  # Note: restart is set to "no" to prevent auto-start on deployment
  # Cloudflared will be started via API when needed
  cloudflared:
    image: cloudflare/cloudflared:latest
    container_name: ${CLOUDFLARED_CONTAINER_NAME}
    restart: "no"
    user: root  # Required to read root-owned 0600 tunnel credentials
    command: tunnel --no-autoupdate run
    environment:
      - TUNNEL_TOKEN=${CLOUDFLARE_TUNNEL_TOKEN:-}
    networks:
      - peta-network
    volumes:
      - ./cloudflared:/etc/cloudflared:ro

volumes:
  postgres_peta_core:
    driver: local
  peta-auth-data:
    driver: local

secrets:
  peta_auth_master_key:
    file: ${PETA_AUTH_MASTER_KEY_SOURCE:-./secrets/peta_auth_master_key}
  peta_auth_client_secrets_json:
    file: ${PETA_AUTH_CLIENT_SECRETS_SOURCE:-./secrets/peta_auth_client_secrets.json}

networks:
  peta-network:
    driver: bridge
```

#### 3. Create .env File

Create this file as the deployment user with mode `0600`; do not use a symbolic
link or share it with group or other users. The automated installer enforces
these constraints and keeps its deployment directory at mode `0700`.

```bash
# ====================================
# Peta-Core Docker Deployment Environment Variables
# ====================================

# -------------------- Environment Configuration --------------------
NODE_ENV=production

# -------------------- Service Port Configuration --------------------
BACKEND_PORT=3002

# -------------------- Database Configuration (for docker-compose) --------------------
DB_USER=peta
DB_PASSWORD=your-database-password-change-in-production
DB_NAME=peta_core_postgres
DB_PORT=5434

# -------------------- Database Connection String --------------------
# Note: Uses Docker Compose service name 'postgres' as hostname (inter-container communication)
# To access database from host, use localhost:5434
DATABASE_URL="postgresql://${DB_USER}:${DB_PASSWORD}@postgres:5432/${DB_NAME}?schema=public"

# -------------------- JWT Secret Configuration --------------------
# ⚠️ Required: generate with `openssl rand -base64 32` before startup
JWT_SECRET=

# Required before storing Cloudflared credentials; keep separate from database backups.
PETA_CLOUDFLARED_CREDENTIALS_KEY=
# Rotation only: set to the old key for one successful startup, then remove it.
# PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS=

# -------------------- Peta Auth Configuration (Optional) --------------------
# Enable the optional peta-auth Compose profile only after provisioning its secrets.
PETA_AUTH_AUTOSTART=false
# Core and Auth images are independently pinned for rollback safety.
PETA_VERSION=1.3.0
PETA_AUTH_VERSION=1.3.0
# Protected host paths for the two Peta Auth Compose secrets.
PETA_AUTH_MASTER_KEY_SOURCE=./secrets/peta_auth_master_key
PETA_AUTH_CLIENT_SECRETS_SOURCE=./secrets/peta_auth_client_secrets.json

# -------------------- Modern MCP 2025-11-25 Rollout (Optional) --------------------
# Leave disabled until modern MCP clients and operators are ready.
# Disabled sessionless modern-looking requests are rejected fail-closed before legacy routing.
MCP_2026_ENABLED=false
# Defaults to MCP_2026_ENABLED. Enables modern probing for HTTP downstream servers.
MCP_2026_DOWNSTREAM_ENABLED=false
MCP_2026_SUPPORTED_VERSIONS=2025-11-25
# Optional exact http(s) origins allowed in a present modern browser Origin header.
# MCP_2026_ALLOWED_ORIGINS=
# Optional canary allowlists; leave empty to allow all modern OAuth clients/tenants.
# MCP_2026_ALLOWED_CLIENT_IDS=
# MCP_2026_ALLOWED_TENANT_IDS=

# Canonical public OAuth/MCP origin when publishing through a tunnel or reverse proxy.
# PETA_PUBLIC_URL=https://peta.example.com
# Trust only the explicitly listed proxy addresses or CIDRs that supply forwarded headers.
# TRUST_PROXY=1
# TRUSTED_PROXY_IPS=127.0.0.1,10.0.0.0/8
# PETA_BOOTSTRAP_SECRET=replace-with-at-least-32-random-characters
# PETA_MAX_RATE_LIMIT_USERS=10000

# -------------------- Logging Configuration (Pino Logger) --------------------
LOG_LEVEL=info
LOG_PRETTY=false
LOG_RESPONSE_MAX_LENGTH=300

# -------------------- Cloudflared Configuration --------------------
CLOUDFLARED_CONTAINER_NAME=peta-core-cloudflared

# -------------------- HTTPS/SSL Configuration (Optional) --------------------
# ENABLE_HTTPS=false
# SSL_CERT_PATH=/path/to/cert.pem
# SSL_KEY_PATH=/path/to/key.pem
```

#### 4. Start Services

```bash
# Start all services
docker compose up -d

# Check service status
docker compose ps

# View logs
docker compose logs -f
```

#### 5. Access Services

- **API Service**: http://localhost:3002
- **Health Check**: http://localhost:3002/health

> **OAuth issuer note:** Docker service names, container ports, host `localhost`, and your public domain are different OAuth issuers from a client perspective. Public Docker deployments require `PETA_PUBLIC_URL=https://your-domain.example` and final public `/mcp` client setup, or `TRUST_PROXY` plus `TRUSTED_PROXY_IPS` configured for the proxy that supplies `X-Forwarded-Proto: https` and `X-Forwarded-Host: your-domain.example`. Raw `Host` fallback is localhost/loopback development-only; never trust arbitrary client-supplied forwarding headers.

## ⚙️ Configuration

### Required Configuration Changes (Production)

```bash
# JWT Secret (random string of at least 32 characters)
JWT_SECRET=$(openssl rand -base64 32)

# Cloudflared database credential key (exactly 32 random bytes, base64 encoded)
PETA_CLOUDFLARED_CREDENTIALS_KEY=$(openssl rand -base64 32)

# Database Password (strong password)
DB_PASSWORD=$(openssl rand -base64 24)
```

Peta Core encrypts `dns_conf.credentials` with AES-256-GCM before persistence. The first startup after upgrading migrates legacy plaintext rows before Cloudflared operations are available. Keep the key in a deployment secret store outside PostgreSQL backups. For rotation, provide the new active key and the old key as `PETA_CLOUDFLARED_CREDENTIALS_KEY_PREVIOUS` for one successful startup, then remove the previous key.

### Optional Configuration

#### Peta Auth (optional)

Peta Core supports OAuth-based integrations (for example Google, Notion, GitHub, and Figma). You can either:

1. Use **Peta-managed OAuth credentials** — requires the `peta-auth` service so Peta secrets remain isolated.
2. Use **your own OAuth credentials** — `peta-auth` is not required.

The default deployment leaves `PETA_AUTH_AUTOSTART=false` and skips
`peta-auth`. After provisioning its secrets, set it to `true` and start the
Compose profile with `docker compose --profile auth up -d`.

#### Protected provisioning and rollback

Provision and rotate the two Auth secret files outside this deployment script.
Replace both files as one protected change, then recreate only `peta-auth`:

```bash
docker compose up -d --no-deps --force-recreate peta-auth
```

Verify the Core-to-Auth flow from the private Compose network. For rollback,
restore the previous protected pair and run the same command. Do not run
`docker compose down -v`, remove `peta-auth-data`, remove the database volume,
or publish port `7788` as part of secret rotation or rollback.

For a Core-only rollback, change `PETA_VERSION` while retaining
`PETA_AUTH_VERSION=1.3.0`; Auth image changes require an explicit
`PETA_AUTH_VERSION` change.

#### Port Changes

If default ports are in use, you can modify them in the `.env` file:

```bash
# Modify service ports
BACKEND_PORT=4002          # Core API port (default 3002)
DB_PORT=5435              # Database port (default 5434)
```

**Start Services:**

```bash
# 1. Modify port configuration in .env file
vim .env

# 2. Restart services for changes to take effect
docker compose down
docker compose up -d

# 3. Access services using new ports
# API: http://localhost:4002
```

#### CustomStdio Runner Behavior (Docker Deployment)

When `peta-core` runs in Docker (`PETA_CORE_IN_DOCKER=true`):

1. `ServerCategory.CustomStdio` with `command` explicitly set to `docker` keeps the existing behavior (no additional wrapper).
2. Other `CustomStdio` commands are wrapped automatically and executed in `petaio/mcp-runner:latest`:

```bash
docker run -i --rm --init ... petaio/mcp-runner:latest <original-command> <original-args...>
```

When the server has configured environment variables, the runner uses its bundled Python 3 to read one JSON line from stdin and execute the original command with those variables. MCP traffic follows on the same stream. The Docker CLI receives its normal host environment and no configured values in its arguments.

Important boundary for v1:

- `peta-core` does not auto-detect or auto-mount arbitrary host project directories.
- Commands that depend on local source directories (for example `npm run dev` over host files) may fail in Docker deployment.

## 📖 Usage Guide

### Health Check

```bash
# Check service health status
curl http://localhost:3002/health

# Should return:
{
  "status": "healthy",
  "uptime": 12345.67,
  "sessions": {
    "active": 0,
    "total": 0
  },
  "socketio": {
    "onlineUsers": 0,
    "totalConnections": 0
  }
}
```

### OAuth 2.0 Authentication

Peta Core supports OAuth 2.0 authorization code + PKCE for user-interactive clients and refresh tokens for renewal.

Authorization-code OAuth requires PKCE `S256`: `/authorize` requires `code_challenge` and `code_challenge_method=S256`, and `/token` requires the corresponding `code_verifier`.

For non-interactive automation, you can also authenticate to `/mcp` and `/admin` using a Peta access token (opaque bearer token) associated with a user.

#### Authorization Code Grant with PKCE

Suitable for user-agent applications (Web, mobile apps):

```bash
# 1. Generate code_verifier and code_challenge
CODE_VERIFIER=$(openssl rand -base64 32 | tr -d "=+/" | cut -c1-43)
CODE_CHALLENGE=$(echo -n $CODE_VERIFIER | openssl dgst -sha256 -binary | base64 | tr -d "=+/" | cut -c1-43)

# 2. Get authorization code (open in browser)
open "http://localhost:3002/authorize?client_id=your_client_id&response_type=code&redirect_uri=http://localhost:3000/callback&code_challenge=$CODE_CHALLENGE&code_challenge_method=S256"

# 3. Exchange authorization code for access token
curl -X POST http://localhost:3002/token \
  -H "Content-Type: application/json" \
  -d '{
    "grant_type": "authorization_code",
    "code": "authorization_code",
    "client_id": "your_client_id",
    "redirect_uri": "http://localhost:3000/callback",
    "code_verifier": "'$CODE_VERIFIER'"
  }'
```

### MCP Protocol Interface

#### Using EventSource Connection

This query-token EventSource example is for the legacy sessionful MCP SSE path only. Modern MCP `2025-11-25` uses POST-based `subscriptions/listen` and rejects query bearer tokens.

```typescript
const token = "YOUR_ACCESS_TOKEN";
const eventSource = new EventSource(
  `http://localhost:3002/mcp?token=${token}`
);

eventSource.onmessage = (event) => {
  const data = JSON.parse(event.data);
  console.log("Received MCP event:", data);
};
```

#### Calling MCP Tools

```bash
curl -X POST http://localhost:3002/mcp \
  -H "Authorization: Bearer YOUR_ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/call",
    "params": {
      "name": "filesystem::read_file",
      "arguments": {
        "path": "/path/to/file.txt"
      }
    }
  }'
```

### API Documentation

For detailed API documentation, please refer to:

- **[API.md](./api/API.md)** - API overview and quick start
- **[ADMIN_API.md](./api/ADMIN_API.md)** - Complete Admin API (80+ operations)
- **[SOCKET_USAGE.md](./api/SOCKET_USAGE.md)** - Socket.IO real-time communication guide

## ☁️ Cloudflared Configuration

The Cloudflared container does not start automatically during deployment (to avoid startup failures), but is defined in docker-compose.yml to provide the runtime environment. Specific configuration (creating tunnels, setting routes, etc.) and startup are completed through peta-core's API. If Cloudflared has been configured before, it will automatically start when the application restarts.

### Configuration Method

Cloudflared configuration is done through the Admin API, with the following interfaces:

- **Update Cloudflared Config** (8001): Create or update tunnel configuration
- **Query Cloudflared Config List** (8002): Query existing configurations
- **Delete Cloudflared Config** (8003): Delete specified configuration
- **Restart Cloudflared** (8004): Restart Cloudflared service
- **Stop Cloudflared** (8005): Stop Cloudflared service

For detailed API interface documentation, please refer to [ADMIN_API.md](./api/ADMIN_API.md).

### Configuration Example

```bash
# Update Cloudflared configuration
curl -X POST http://localhost:3002/admin \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "admin.updateCloudflaredConfig",
    "params": {
      "proxyKey": "your-proxy-key",
      "tunnelId": "your-tunnel-id",
      "subdomain": "your-subdomain.example.com",
      "credentials": {
        "TunnelSecret": "your-tunnel-secret"
      }
    }
  }'
```

### Configuration Directory

Cloudflared configuration files are stored in the `./cloudflared` directory, which is mounted to the container's `/etc/cloudflared`. The deployment directory and helper are created under `umask 077`, `./cloudflared` is mode `0700`, and Peta Core atomically writes process-owned regular files with mode `0600`. Cloudflared runs as root so it can read those owner-only files. Configuration is automatically generated and managed through the API.

Peta Core refuses to replace symbolic links, hard links, permissive files, or files owned by another account. To upgrade an existing installation, run these steps from the deployment directory.

1. Stop Peta Core and Cloudflared. Make `./cloudflared` and its files owned by the account that runs Peta Core (UID 0 in the generated Docker setup). Set the directory to `0700` and each regular file to `0600`.
2. Set `PETA_CLOUDFLARED_CREDENTIALS_KEY` in the protected `.env` file and pass it to **peta-core** as in the Compose example. Generate a new key only for the first migration from plaintext. For an encrypted database, restore its matching key. Set `user: root` and mount `./cloudflared:/etc/cloudflared:ro` on the **cloudflared** service. Keep the Peta Core mount writable.
3. Run `docker compose create --force-recreate cloudflared` to apply the new user and mount to the stopped container. A restart reuses the old container configuration.
4. Run `docker compose up -d peta-core` and check the tunnel status through the Admin API. Core verifies the stored credentials before listening. Correct any key errors and retry with the matching key. Failed file generation leaves encrypted credentials available for a retry.

When Core runs inside Docker it checks the sibling container's user and read-only configuration mount before starting or restarting it. Recreate an outdated or missing container on the host using step 3. Host-run Core uses Compose directly to apply configuration changes on startup and recreate Cloudflared on an explicit restart.

## ❓ FAQ

### Q1: Service fails to start?

**A**: Check if ports are in use:

```bash
# Check port usage
lsof -i :3002
lsof -i :5434

# Stop processes using the ports
kill -9 <PID>
```

### Q2: How do I update or roll back Peta Core?

**A**: Use a versioned image tag for a repeatable deployment. Before running
these steps, confirm that the Core, Console, and Auth `1.3.0` manifests are
available for both `linux/amd64` and `linux/arm64`. Set the `peta-core.image`
value in `docker-compose.yml` to `bcdunia/peta-core:1.3.0`, then pull and recreate
only that service:

```bash
# Pull the pinned Peta Core release
docker compose pull peta-core

# Recreate Peta Core without restarting PostgreSQL
docker compose up -d peta-core

# Verify successful update
docker compose ps peta-core
```

To roll back, replace `1.3.0` with the previously deployed version tag and run the same commands. Reserve `latest` for non-production evaluation because it can move between pulls.

### Publishing the Core image

Release publication is semver-only. `docker-build-push.sh` reads `package.json`,
publishes only `bcdunia/peta-core:<version>`, requires
`PETA_RELEASE_PUSH=1`, `DOCKER_HUB_IMMUTABLE_TAG_POLICY=enabled`, and a
lowercase 40-character `PETA_RELEASE_GIT_SHA` equal to `HEAD`. It rejects
tracked changes and builds only the `git archive` tar stream for that commit.
It requires GNU `timeout`, `gtimeout`, or Perl support and limits Docker
Buildx publication to 15 minutes. The local publication command receives
`TERM` on timeout and `KILL` after 30 seconds if it is still running. This bounds
the publication command itself; detached or daemonized descendants outside its
process group are not covered. It fails closed when no hard-timeout runner is
available, the build times out, the target tag exists, or registry state is unreadable, then
verifies the post-push digest plus `linux/amd64` and `linux/arm64` before
reporting success. It never publishes `latest`, date tags, or mutable aliases. The GHCR
script is intentionally disabled for this release boundary.

`scripts/release-main.js publish` is unconditionally disabled and never pushes
source, Docker images, Git tags, or GitHub Releases. Use the normal reviewed Git
flow for source and the Docker command above for the immutable semver image.
The historical Console Origin certificate was revoked on 2026-08-30, removed
from the Cloudflare inventory, and recorded in Cloudflare's signed CRL without
regressing the active public sites. Public tags and GitHub Releases therefore
use a separately approved operator process after the exact image and
release-note gates pass; repository-local evidence files are not accepted as
authorization.

### Q3: Database connection failed?

**A**: Check database container status:

```bash
# View database logs
docker compose logs postgres

# Restart database
docker compose restart postgres

# Check database health status
docker compose ps postgres
```

### Q4: How to configure Cloudflared?

**A**: Cloudflared configuration is done through the API, no need to manually edit configuration files. Please refer to the [Cloudflared Configuration](#cloudflared-configuration) section.

## 🔧 Troubleshooting

### View Logs

```bash
# View all service logs
docker compose logs -f

# View specific service logs
docker compose logs -f peta-core
docker compose logs -f postgres
docker compose logs -f cloudflared

# View last 100 lines of logs
docker compose logs --tail 100 peta-core
```

### Restart Services

```bash
# Restart all services
docker compose restart

# Restart specific service
docker compose restart peta-core
docker compose restart postgres
```

### Complete Reset

```bash
# ⚠️ Warning: This will delete all data!
docker compose down -v
docker compose up -d
```

### Health Check

```bash
# Check service health status
curl http://localhost:3002/health

# Check database connection
docker compose exec postgres pg_isready -U peta -d peta_core_postgres
```

## 📊 Monitoring and Maintenance

### Resource Monitoring

```bash
# View container resource usage
docker stats

# View disk usage
docker system df

# Clean up unused resources
docker system prune -a
```

### Regular Maintenance

Recommended weekly tasks:

```bash
# 1. Check logs for anomalies
docker compose logs --since 7d | grep -i error

# 2. Update images
docker compose pull
docker compose up -d

# 3. Backup data (see backup instructions below)
```

### Data Backup

Store the matching `PETA_CLOUDFLARED_CREDENTIALS_KEY` in a separate secret store for the lifetime of each encrypted backup. Stop all Core workers before restoring the database. Restore that key before starting Core, even if the installer generated a new value for a fresh deployment directory. For a rollback to Core versions that read only plaintext credentials, restore a protected pre-migration snapshot with the corresponding Core version.

```bash
# Backup PostgreSQL data
docker compose exec postgres pg_dump -U peta peta_core_postgres > backup_$(date +%Y%m%d_%H%M%S).sql

# Restore data
docker compose exec -T postgres psql -U peta peta_core_postgres < backup_20250101_120000.sql
```

## 🔐 Security Recommendations

1. **Protect Environment Secrets**: Keep `.env` current-user-owned with mode `0600` and never use a symbolic link
2. **Change Default Passwords**: For production, be sure to change all default passwords
3. **Use HTTPS**: Configure SSL certificates and enable HTTPS
4. **Firewall Configuration**: Restrict database port (5434) to local access only
5. **Regular Backups**: Set up automatic backup tasks
6. **Log Auditing**: Regularly check access logs
7. **Update Maintenance**: Keep up to date with the latest version

## 📞 Support and Feedback

- **Documentation**: Check the project documentation directory
- **Issue Reporting**: Submit Issues to the project repository
- **API Documentation**: Refer to [docs/api/](./api/) directory

## 📄 License

Peta Core is licensed under the Elastic License 2.0 (ELv2). See the LICENSE file for details.

---

**Enjoy using Peta-Core!** 🎉

If you have any questions, feel free to check the documentation or submit an Issue.
