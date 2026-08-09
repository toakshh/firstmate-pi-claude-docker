# Firstmate + Pi + Claude Code + OmniRoute — Docker Setup

A lightweight Docker image (Alpine-based) that bundles:
- **Pi Coding Agent** v0.84.1
- **Claude Code CLI** v2.1.226
- **OmniRoute** v3.8.49 (160+ providers, OpenAI-compatible API on port 20128)
- All supporting tools: `chrome-devtools-axi`, `gh-axi`, `lavish-axi`, `quota-axi`, `tasks-axi`

## Quick Start

```bash
# 1. Clone / navigate to this directory
cd /path/to/firstmate

# 2. Copy env template and fill in ALL secrets
cp .env.example .env
# Edit .env with your generated secrets (see "Generating Secrets" below)

# 3. Build and run
docker compose up -d --build

# 4. Verify OmniRoute is healthy
curl http://localhost:20128/health

# 5. Use Pi / Claude Code inside the container
docker exec -it firstmate-pi-claude pi --help
docker exec -it firstmate-pi-claude claude --help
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
┌─────────────────────────────────────────────────────────────┐
│  Docker Container (Alpine + Node 24)                        │
│                                                             │
│  ┌─────────────┐    ┌──────────────┐    ┌───────────────┐  │
│  │   Pi CLI    │───▶│  OmniRoute   │◀───│  Claude Code  │  │
│  │  (port 0)   │    │  :20128      │    │  (env-based)  │  │
│  └─────────────┘    └──────┬───────┘    └───────────────┘  │
│                            │                                │
│                   ┌────────▼────────┐                        │
│                   │  SQLite + WAL   │  (persisted in volume) │
│                   └─────────────────┘                        │
└─────────────────────────────────────────────────────────────┘
```

- **Pi** uses the `omni` provider → routes through OmniRoute
- **Claude Code** uses `ANTHROPIC_BASE_URL=http://localhost:20128` → routes through OmniRoute
- **OmniRoute** exposes OpenAI-compatible API on `0.0.0.0:20128`

## Volumes (Persistent Data)

| Volume | Path in Container | Contents |
|--------|-------------------|----------|
| `firstmate-omniroute` | `/home/app/.omniroute` | OmniRoute SQLite DB, logs, config |
| `firstmate-pi` | `/home/app/.pi` | Pi settings, models cache, denylists |
| `firstmate-claude` | `/home/app/.claude` | Claude Code settings, history, cache |

## Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `JWT_SECRET` | Yes | OmniRoute dashboard session signing |
| `API_KEY_SECRET` | Yes | Encrypts provider API keys at rest |
| `INITIAL_PASSWORD` | Yes | First admin password for dashboard |
| `STORAGE_ENCRYPTION_KEY` | Yes | OmniRoute storage encryption |
| `ANTHROPIC_AUTH_TOKEN` | Yes | Your Anthropic-compatible token |

## Using Pi / Claude Code from Host

```bash
# Run Pi interactively
docker exec -it firstmate-pi-claude pi

# Run Claude Code interactively
docker exec -it firstmate-pi-claude claude

# Or run one-off commands
docker exec firstmate-pi-claude pi --version
docker exec firstmate-pi-claude claude --version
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

~200-300MB compressed (Alpine + Node 24 + all global packages)