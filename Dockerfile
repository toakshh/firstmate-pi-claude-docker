# Firstmate + Pi + Claude Code + OmniRoute — Lightweight Docker Image
# Usage: docker build -t firstmate-pi-claude .
#        docker run -d --name firstmate -p 20128:20128 \
#          -e JWT_SECRET=... -e API_KEY_SECRET=... -e INITIAL_PASSWORD=... \
#          -e STORAGE_ENCRYPTION_KEY=... -e ANTHROPIC_AUTH_TOKEN=... \
#          -v firstmate-data:/home/app/.omniroute \
#          -v firstmate-pi:/home/app/.pi \
#          -v firstmate-claude:/home/app/.claude \
#          -v firstmate-firstmate:/home/app/.firstmate \
#          firstmate-pi-claude

FROM node:24-alpine AS base

# Install runtime deps (sqlite3, curl, tini for signal handling) + bash + python3 + Playwright deps
RUN apk add --no-cache \
    sqlite-libs \
    curl \
    tini \
    su-exec \
    bash \
    python3 \
    py3-pip \
    # Playwright system dependencies
    chromium \
    nss \
    freetype \
    freetype-dev \
    harfbuzz \
    ca-certificates \
    ttf-freefont \
    # Git for Firstmate operations
    git \
    openssh-client \
    && npm config set unsafe-perm true

# Create non-root user
RUN adduser -D -h /home/app -s /bin/bash app

WORKDIR /home/app

# ---- Builder: install global packages ----
FROM base AS builder

RUN npm install -g \
    @earendil-works/pi-coding-agent@0.84.1 \
    @anthropic-ai/claude-code@2.1.226 \
    omniroute@3.8.49 \
    chrome-devtools-axi@0.1.28 \
    gh-axi@0.1.29 \
    lavish-axi@0.1.45 \
    quota-axi@0.1.17 \
    tasks-axi@0.2.4 \
    @playwright/mcp@latest \
    @modelcontextprotocol/server-node@latest

# Pre-warm Playwright browser
RUN npx playwright install chromium 2>/dev/null || true

# ---- Runtime: copy node_modules from builder ----
FROM base AS runtime

COPY --from=builder /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=builder /usr/local/bin /usr/local/bin

# Create config directories
RUN mkdir -p \
    /home/app/.omniroute \
    /home/app/.pi/agent \
    /home/app/.claude \
    /home/app/.firstmate/{data,state,config,projects,bin} \
    /home/app/.local/node/lib/node_modules \
    && chown -R app:app /home/app

# Symlink global node_modules to where omniroute expects them (optional, for compatibility)
RUN ln -sf /usr/local/lib/node_modules /home/app/.local/node/lib/node_modules 2>/dev/null || true

# Default config for Pi (uses omni provider)
RUN echo '{\n  "lastChangelogVersion": "0.84.1",\n  "theme": "dark",\n  "defaultProvider": "omni",\n  "defaultModel": "claude/oc/deepseek-v4-flash-free",\n  "defaultThinkingLevel": "medium",\n  "packages": ["npm:pi-mcp-adapter", "npm:omniroute-pi-extension"],\n  "hideThinkingBlock": false,\n  "imports": ["claude-code", "codex"],\n  "mcpServers": {\n    "node_repl": { "command": "npx", "args": ["@modelcontextprotocol/server-node@latest"]},\n    "playwright": {\n      "command": "npx",\n      "args": ["@playwright/mcp@latest"]\n    }\n  }\n}' > /home/app/.pi/agent/settings.json.default && chown app:app /home/app/.pi/agent/settings.json.default

# Default config for Claude Code (points to local OmniRoute)
RUN echo '{\n  "env": {\n    "ANTHROPIC_BASE_URL": "http://localhost:20128",\n    "ANTHROPIC_AUTH_TOKEN": "${ANTHROPIC_AUTH_TOKEN}",\n    "ANTHROPIC_MODEL": "auto/best-coding",\n    "ANTHROPIC_SMALL_FAST_MODEL": "auto/best-coding-fast",\n    "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY": "1"\n  },\n  "permissions": { "defaultMode": "bypassPermissions" },\n  "model": "claude/oc/nemotron-3-ultra-free",\n  "effortLevel": "medium",\n  "skipDangerousModePermissionPrompt": true\n}' > /home/app/.claude/settings.json.template && chown app:app /home/app/.claude/settings.json.template

# Default Firstmate config
RUN echo "claude" > /home/app/.firstmate/config/crew-harness && \
    echo "tasks-axi" > /home/app/.firstmate/config/backlog-backend && \
    echo "tmux" > /home/app/.firstmate/config/backend && \
    echo '# Captain preferences\n\n- Address the user as "Aksh" always, instead of "captain". Requested by Aksh on 2026-08-06; this overrides the default "captain" address in AGENTS.md for this home.' > /home/app/.firstmate/data/captain.md && \
    chown -R app:app /home/app/.firstmate

# Firstmate wrapper scripts - enforce Firstmate-only access
RUN cat > /home/app/.firstmate/bin/pi <<'EOF'\n#!/bin/bash\n# Pi wrapper — ONLY runs through Firstmate\nif [[ -z "${FIRSTMATE_SESSION:-}" && -z "${FM_HOME:-}" ]]; then\n    echo "Error: Pi must be invoked through Firstmate." >&2\n    echo "Run: fm-pi <args>  OR  firstmate-spawn pi <args>" >&2\n    exit 1\nfi\nif [[ -n "${FIRSTMATE_CONTAINER:-}" ]]; then\n    exec /usr/local/bin/pi "$@"\nfi\nexec firstmate-spawn pi "$@"\nEOF\nchmod +x /home/app/.firstmate/bin/pi

RUN cat > /home/app/.firstmate/bin/claude <<'EOF'\n#!/bin/bash\n# Claude Code wrapper — ONLY runs through Firstmate\nif [[ -z "${FIRSTMATE_SESSION:-}" && -z "${FM_HOME:-}" ]]; then\n    echo "Error: Claude Code must be invoked through Firstmate." >&2\n    echo "Run: fm-claude <args>  OR  firstmate-spawn claude <args>" >&2\n    exit 1\nfi\nif [[ -n "${FIRSTMATE_CONTAINER:-}" ]]; then\n    exec /usr/local/bin/claude "$@"\nfi\nexec firstmate-spawn claude "$@"\nEOF\nchmod +x /home/app/.firstmate/bin/claude

RUN cat > /home/app/.firstmate/bin/firstmate-spawn <<'EOF'\n#!/bin/bash\n# firstmate-spawn — Spawn Pi or Claude Code via Firstmate'\''s Docker runtime\nset -euo pipefail\nTOOL="${1:-}"\nshift || true\nif [[ -z "$TOOL" ]]; then\n    echo "Usage: firstmate-spawn <pi|claude> [args...]" >&2\n    exit 1\nfi\ncase "$TOOL" in\n    pi)\n        exec /usr/local/bin/pi "$@" ;;\n    claude)\n        exec /usr/local/bin/claude "$@" ;;\n    *)\n        echo "Unknown tool: $TOOL. Use '\''pi'\'' or '\''claude'\''" >&2\n        exit 1\n        ;;\nesac\nEOF\nchmod +x /home/app/.firstmate/bin/firstmate-spawn

RUN cat > /home/app/.firstmate/bin/fm-pi <<'EOF'\n#!/bin/bash\nexec firstmate-spawn pi "$@"\nEOF\nchmod +x /home/app/.firstmate/bin/fm-pi

RUN cat > /home/app/.firstmate/bin/fm-claude <<'EOF'\n#!/bin/bash\nexec firstmate-spawn claude "$@"\nEOF\nchmod +x /home/app/.firstmate/bin/fm-claude

# Entrypoint script
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

# Expose OmniRoute port
EXPOSE 20128

# Use tini for proper signal handling
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["omniroute", "--no-open"]