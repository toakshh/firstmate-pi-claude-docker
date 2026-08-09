#!/bin/sh
# docker-entrypoint.sh — Firstmate + Pi + Claude Code + OmniRoute
# Generates runtime configs from environment variables, then starts OmniRoute.

set -eu

# Colors for output
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
NC='\033[0m'

log() { printf "${GREEN}[entrypoint]${NC} %s\n" "$*"; }
warn() { printf "${YELLOW}[entrypoint]${NC} %s\n" "$*"; }
err() { printf "${RED}[entrypoint]${NC} %s\n" "$*"; }

# Required secrets - check at startup
REQUIRED_VARS="JWT_SECRET API_KEY_SECRET INITIAL_PASSWORD STORAGE_ENCRYPTION_KEY ANTHROPIC_AUTH_TOKEN"
for var in $REQUIRED_VARS; do
    eval val="\$$var"
    if [ -z "$val" ]; then
        err "Required environment variable $var is not set"
        exit 1
    fi
done

log "All required secrets present"

# Ensure data directories exist
mkdir -p /home/app/.omniroute /home/app/.pi/agent /home/app/.claude /home/app/.firstmate/{data,state,config,projects,bin}

# Generate OmniRoute .env from environment
log "Generating OmniRoute .env"
cat > /home/app/.omniroute/.env <<EOF
JWT_SECRET=${JWT_SECRET}
API_KEY_SECRET=${API_KEY_SECRET}
INITIAL_PASSWORD=${INITIAL_PASSWORD}
STORAGE_ENCRYPTION_KEY=${STORAGE_ENCRYPTION_KEY}
EOF

# Generate Pi settings.json (inject ANTHROPIC_AUTH_TOKEN if provided)
log "Generating Pi settings.json"
cat > /home/app/.pi/agent/settings.json <<EOF
{
  "lastChangelogVersion": "0.84.1",
  "theme": "dark",
  "defaultProvider": "omni",
  "defaultModel": "claude/oc/deepseek-v4-flash-free",
  "defaultThinkingLevel": "medium",
  "packages": ["npm:pi-mcp-adapter", "npm:omniroute-pi-extension"],
  "hideThinkingBlock": false,
  "imports": ["claude-code", "codex"],
  "mcpServers": {
    "node_repl": { "command": "npx", "args": ["@modelcontextprotocol/server-node@latest"]},
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest"]
    }
  }
}
EOF

# Generate Claude Code settings.json (substitute ANTHROPIC_AUTH_TOKEN)
log "Generating Claude Code settings.json"
cat > /home/app/.claude/settings.json <<EOF
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:20128",
    "ANTHROPIC_AUTH_TOKEN": "${ANTHROPIC_AUTH_TOKEN}",
    "ANTHROPIC_MODEL": "auto/best-coding",
    "ANTHROPIC_SMALL_FAST_MODEL": "auto/best-coding-fast",
    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"
  },
  "permissions": { "defaultMode": "bypassPermissions" },
  "model": "claude/oc/nemotron-3-ultra-free",
  "effortLevel": "medium",
  "skipDangerousModePermissionPrompt": true
}
EOF

# Initialize Firstmate config if not present
if [ ! -f /home/app/.firstmate/config/crew-harness ]; then
    log "Initializing Firstmate config..."
    echo "claude" > /home/app/.firstmate/config/crew-harness
    echo "tasks-axi" > /home/app/.firstmate/config/backlog-backend
    echo "tmux" > /home/app/.firstmate/config/backend
fi

if [ ! -f /home/app/.firstmate/data/captain.md ]; then
    cat > /home/app/.firstmate/data/captain.md <<'EOF'
# Captain preferences

- Address the user as "Aksh" always, instead of "captain". Requested by Aksh on 2026-08-06; this overrides the default "captain" address in AGENTS.md for this home.
EOF
fi

# Ensure correct ownership (in case volumes mounted as root)
chown -R app:app /home/app/.omniroute /home/app/.pi /home/app/.claude /home/app/.firstmate 2>/dev/null || true

log "Setup complete. After adding credentials + loading models, run the model tester:"
log "    docker exec -it firstmate-pi-claude omni-model-test"
log "    # or:  omni-model-test --dry-run   (preview only)"

# If running as root, drop to app user; otherwise run as current user
if [ "$(id -u)" = "0" ]; then
    log "Dropping to app user and starting OmniRoute..."
    exec su-exec app "$@"
else
    log "Starting OmniRoute as $(whoami)..."
    exec "$@"
fi