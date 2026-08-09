# Firstmate + Pi + Claude Code + OmniRoute — Docker Setup

A Docker image that bundles **Firstmate** (the fleet orchestrator) as the **sole gateway** to:
- **Pi Coding Agent** v0.84.1
- **Claude Code CLI** v2.1.226
- **OmniRoute** v3.8.49 (160+ providers, OpenAI-compatible API on port 20128)
- All supporting tools: `chrome-devtools-axi`, `gh-axi`, `lavish-axi`, `quota-axi`, `tasks-axi`
- MCP servers: Playwright, node_repl

## Key Principle

**Firstmate is the only way to access Pi and Claude Code.** Direct `docker exec` to Pi/Claude is blocked by design. All access goes through Firstmate's wrapper scripts.

## Quick Start (New Machine)

```bash
# One-command bootstrap (installs Docker, Node, Firstmate, builds image, starts runtime)
curl -fsSL https://raw.githubusercontent.com/toakshh/firstmate-pi-claude-docker/main/bootstrap.sh | bash

# OR clone and run locally
git clone https://github.com/toakshh/firstmate-pi-claude-docker.git
cd firstmate-pi-claude-docker
./bootstrap.sh
```

## Manual Setup (If You Already Have Docker)

```bash
# 1. Clone the Docker runtime repo
git clone https://github.com/toakshh/firstmate-pi-claude-docker.git
cd firstmate-pi-claude-docker

# 2. Copy env template and fill in ALL secrets
cp .env.example .env
# Edit .env with your generated secrets (see "Generating Secrets" below)

# 3. Build and run
docker compose up -d --build

# 4. Verify OmniRoute is healthy
curl http://localhost:20128/health

# 5. Start Firstmate session (this sets up the environment)
# First, clone Firstmate repo if not already:
git clone https://github.com/kunchenguid/firstmate.git ~/firstmate

# Then start a Firstmate session
export FM_HOME=~/.firstmate
export FIRSTMATE_DIR=~/firstmate
export PATH="$FM_HOME/bin:$FIRSTMATE_DIR/bin:$PATH"
~/firstmate/bin/fm-session-start.sh

# 6. Use Pi / Claude Code THROUGH FIRSTMATE ONLY
fm-pi --help          # Pi via Firstmate
fm-claude --help      # Claude Code via Firstmate
# OR
firstmate-spawn pi --help
firstmate-spawn claude --help
```

## Generating Secrets

```bash
# JWT_SECRET (for OmniRoute dashboard sessions)
openssl rand -base64 48

# API_KEY_SECRET (encrypts provider API keys in SQLite)
openssl rand -hex 32

# STORAGE_ENCRYPTION_KEY (your local OmniRoute encryption key)
openssl rand -hex 32

# INITIAL_PASSWORD - choose a strong password for first OmniRoute dashboard login

# ANTHROPIC_AUTH_TOKEN - your token for OmniRoute (the one you use locally)
```

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│  Host Machine                                                   │
│  ┌─────────────────────┐                                       │
│  │   Firstmate CLI     │  (fm-start, fm-pi, fm-claude,        │
│  │   (orchestrator)    │   firstmate-spawn)                   │
│  └──────────┬──────────┘                                       │
│             │ spawns via docker exec                           │
│             ▼                                                  │
│  ┌─────────────────────────────────────────────────────────┐  │
│  │  Docker Container (Alpine + Node 24)                    │  │
│  │                                                         │  │
│  │  ┌─────────────┐    ┌──────────────┐    ┌───────────┐  │  │
│  │  │   Pi CLI    │───▶│  OmniRoute   │◀───│  Claude   │  │  │
│  │  │  (blocked   │    │  :20128      │    │  Code     │  │  │
│  │  │   direct)   │    │              │    │(blocked)  │  │  │
│  │  └─────────────┘    └──────┬───────┘    └───────────┘  │  │
│  │                            │                             │  │
│  │                   ┌────────▼────────┐                    │  │
│  │                   │  SQLite + WAL   │  (persisted vol)   │  │
│  │                   └─────────────────┘                    │  │
│  │                                                         │  │
│  │  ┌─────────────────────────────────────────────────┐   │  │
│  │  │  Firstmate Config (.firstmate/)                 │   │  │
│  │  │  - Wrappers: pi, claude → block direct access   │   │  │
│  │  │  - firstmate-spawn → allows via Firstmate only  │   │  │
│  │  └─────────────────────────────────────────────────┘   │  │
│  └─────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

- **Pi** uses the `omni` provider → routes through OmniRoute
- **Claude Code** uses `ANTHROPIC_BASE_URL=http://localhost:20128` → routes through OmniRoute
- **OmniRoute** exposes OpenAI-compatible API on `0.0.0.0:20128`
- **Firstmate wrappers** block direct `pi` / `claude` calls — only `firstmate-spawn` works

## Volumes (Persistent Data)

| Volume | Path in Container | Contents |
|--------|-------------------|----------|
| `firstmate-omniroute` | `/home/app/.omniroute` | OmniRoute SQLite DB, logs, config |
| `firstmate-pi` | `/home/app/.pi` | Pi settings, models cache, denylists |
| `firstmate-claude` | `/home/app/.claude` | Claude Code settings, history, cache |
| `firstmate-firstmate` | `/home/app/.firstmate` | Firstmate config, wrappers, data |

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `JWT_SECRET` | Yes | OmniRoute dashboard session signing |
| `API_KEY_SECRET` | Yes | Encrypts provider API keys at rest |
| `INITIAL_PASSWORD` | Yes | First admin password for dashboard |
| `STORAGE_ENCRYPTION_KEY` | Yes | OmniRoute storage encryption |
| `ANTHROPIC_AUTH_TOKEN` | Yes | Your Anthropic-compatible token |

## Firstmate Commands (The ONLY Way In)

```bash
# Start Firstmate session (loads config, backlog, supervision)
fm-start

# Use Pi through Firstmate
fm-pi                    # Interactive Pi session
fm-pi --version          # One-off command
firstmate-spawn pi --help

# Use Claude Code through Firstmate
fm-claude                # Interactive Claude session
fm-claude --help         # One-off command
firstmate-spawn claude --help

# Direct docker exec is BLOCKED:
# docker exec -it firstmate-pi-claude pi        # → ERROR: must use Firstmate
# docker exec -it firstmate-pi-claude claude    # → ERROR: must use Firstmate
```

## Health Check

```bash
curl http://localhost:20128/health
# Expected: {"status":"ok",...}
```

## Stopping

```bash
docker compose down
# Data persists in Docker volumes
```

## Full Reset (⚠️ destroys all data)

```bash
docker compose down -v
```

## Image Size

~400-500MB compressed (Alpine + Node 24 + Chromium + all global packages + Firstmate config)

## Bootstrap Script Details

The `bootstrap.sh` script:
1. Detects OS (Ubuntu/Debian, Fedora/RHEL, Arch, macOS)
2. Installs Docker, Docker Compose, Node.js 24 (via fnm), GitHub CLI
3. Clones Firstmate repo to `~/firstmate`
4. Clones Docker runtime repo to `~/firstmate-pi-claude-docker`
5. Creates `~/.firstmate/` with config, data, state directories
6. Creates Firstmate-only wrapper scripts in `~/.firstmate/bin/`
7. Builds and starts Docker containers
8. Waits for OmniRoute health check

After bootstrap, add to your shell rc (`.bashrc`, `.zshrc`):
```bash
export FM_HOME="$HOME/.firstmate"
export FIRSTMATE_DIR="$HOME/firstmate"
export DOCKER_DIR="$HOME/firstmate-pi-claude-docker"
export PATH="$FM_HOME/bin:$FIRSTMATE_DIR/bin:$PATH"
```

Then: `fm-start` to begin.