#!/bin/bash
# firstmate-bootstrap.sh — Complete Firstmate + Pi/Claude/OmniRoute setup for a new machine
# Run once on a fresh machine: curl -fsSL https://raw.githubusercontent.com/toakshh/firstmate-pi-claude-docker/main/bootstrap.sh | bash
# Or clone the repo and run ./bootstrap.sh

set -euo pipefail

# Colors
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
RED='\033[0;31m'
BLUE='\033[0;34m'
NC='\033[0m'

log() { printf "${GREEN}[bootstrap]${NC} %s\n" "$*"; }
warn() { printf "${YELLOW}[bootstrap]${NC} %s\n" "$*"; }
err() { printf "${RED}[bootstrap]${NC} %s\n" "$*"; }
info() { printf "${BLUE}[bootstrap]${NC} %s\n" "$*"; }

# Configuration
FIRSTMATE_REPO="https://github.com/kunchenguid/firstmate.git"
DOCKER_REPO="https://github.com/toakshh/firstmate-pi-claude-docker.git"
FIRSTMATE_DIR="${HOME}/firstmate"
DOCKER_DIR="${HOME}/firstmate-pi-claude-docker"
FM_HOME="${HOME}/.firstmate"

# Check OS
detect_os() {
    if [[ -f /etc/os-release ]]; then
        . /etc/os-release
        OS=$ID
        VERSION=$VERSION_ID
    elif [[ "$OSTYPE" == "darwin"* ]]; then
        OS="macos"
    elif [[ "$OSTYPE" == "msys" || "$OSTYPE" == "cygwin" ]]; then
        OS="windows"
    else
        OS="unknown"
    fi
    log "Detected OS: $OS"
}

# Install Docker
install_docker() {
    if command -v docker &>/dev/null && docker compose version &>/dev/null; then
        log "Docker already installed: $(docker --version)"
        return 0
    fi

    case "$OS" in
        ubuntu|debian)
            log "Installing Docker on Ubuntu/Debian..."
            sudo apt-get update -qq
            sudo apt-get install -y -qq ca-certificates curl gnupg lsb-release
            sudo install -m 0755 -d /etc/apt/keyrings
            curl -fsSL https://download.docker.com/linux/$OS/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
            echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/$OS $(lsb_release -cs) stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
            sudo apt-get update -qq
            sudo apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin
            sudo usermod -aG docker "$USER"
            warn "Docker installed. You may need to log out and back in for group changes to take effect."
            ;;
        fedora|centos|rhel)
            log "Installing Docker on Fedora/RHEL..."
            sudo dnf -y install dnf-plugins-core
            sudo dnf config-manager --add-repo https://download.docker.com/linux/fedora/docker-ce.repo
            sudo dnf -y install docker-ce docker-ce-cli containerd.io docker-compose-plugin
            sudo systemctl enable --now docker
            sudo usermod -aG docker "$USER"
            ;;
        arch|manjaro)
            log "Installing Docker on Arch..."
            sudo pacman -S --noconfirm docker docker-compose
            sudo systemctl enable --now docker
            sudo usermod -aG docker "$USER"
            ;;
        macos)
            log "On macOS, please install Docker Desktop from https://docker.com/products/docker-desktop"
            warn "After installing Docker Desktop, run this script again."
            exit 1
            ;;
        *)
            err "Unsupported OS: $OS. Please install Docker manually."
            exit 1
            ;;
    esac
}

# Install Node.js (for Firstmate CLI tools)
install_node() {
    if command -v node &>/dev/null && [[ $(node --version | cut -d'v' -f2 | cut -d'.' -f1) -ge 20 ]]; then
        log "Node.js already installed: $(node --version)"
        return 0
    fi

    log "Installing Node.js 24 via fnm..."
    if command -v fnm &>/dev/null; then
        fnm install 24
        fnm default 24
    else
        curl -fsSL https://fnm.vercel.app/install | bash
        export PATH="$HOME/.local/share/fnm:$PATH"
        eval "$(fnm env)"
        fnm install 24
        fnm default 24
    fi
    eval "$(fnm env)"
    log "Node.js installed: $(node --version)"
}

# Install GitHub CLI
install_gh() {
    if command -v gh &>/dev/null; then
        log "GitHub CLI already installed: $(gh --version | head -1)"
        return 0
    fi

    case "$OS" in
        ubuntu|debian)
            sudo apt-get install -y -qq gh
            ;;
        fedora|centos|rhel)
            sudo dnf -y install gh
            ;;
        arch|manjaro)
            sudo pacman -S --noconfirm github-cli
            ;;
        macos)
            brew install gh
            ;;
        *)
            warn "Please install GitHub CLI manually: https://cli.github.com"
            ;;
    esac
}

# Setup Firstmate repository
setup_firstmate() {
    log "Setting up Firstmate repository..."

    if [[ -d "$FIRSTMATE_DIR/.git" ]]; then
        log "Firstmate repo exists, pulling latest..."
        cd "$FIRSTMATE_DIR"
        git pull --ff-only
    else
        log "Cloning Firstmate..."
        git clone "$FIRSTMATE_REPO" "$FIRSTMATE_DIR"
        cd "$FIRSTMATE_DIR"
    fi

    # Make scripts executable
    chmod +x bin/*.sh 2>/dev/null || true
    chmod +x bin/backends/*.sh 2>/dev/null || true

    # Create FM_HOME structure
    mkdir -p "$FM_HOME"/{data,state,config,projects}
    mkdir -p "$FM_HOME/data"

    # Initialize config files if they don't exist
    [[ -f "$FM_HOME/config/crew-harness" ]] || echo "claude" > "$FM_HOME/config/crew-harness"
    [[ -f "$FM_HOME/config/backlog-backend" ]] || echo "tasks-axi" > "$FM_HOME/config/backlog-backend"
    [[ -f "$FM_HOME/config/backend" ]] || echo "tmux" > "$FM_HOME/config/backend"

    # Create captain.md with your preference
    if [[ ! -f "$FM_HOME/data/captain.md" ]]; then
        cat > "$FM_HOME/data/captain.md" <<'EOF'
# Captain preferences

- Address the user as "Aksh" always, instead of "captain". Requested by Aksh on 2026-08-06; this overrides the default "captain" address in AGENTS.md for this home.
EOF
    fi

    log "Firstmate repository ready at $FIRSTMATE_DIR"
}

# Apply the captain's AGENTS.md customizations from the docker repo (runs after docker repo is cloned)
apply_agents_customizations() {
    local docker_repo_agents="$DOCKER_DIR/agents-customizations.diff"
    if [[ -f "$docker_repo_agents" ]]; then
        if grep -q "Do not over-think or over-analyze" "$FIRSTMATE_DIR/AGENTS.md" 2>/dev/null; then
            log "AGENTS.md customizations already applied"
        else
            log "Applying captain's AGENTS.md customizations..."
            if patch -p1 -d "$FIRSTMATE_DIR" --forward < "$docker_repo_agents" 2>/dev/null; then
                log "AGENTS.md customizations applied"
            else
                warn "Could not apply AGENTS.md customizations (may already be applied or context changed)"
            fi
        fi
    else
        warn "No agents-customizations.diff found in docker repo — skipping AGENTS.md customization"
    fi
}

# Setup Docker runtime (Pi + Claude Code + OmniRoute)
setup_docker_runtime() {
    log "Setting up Docker runtime (Pi + Claude Code + OmniRoute)..."

    if [[ -d "$DOCKER_DIR/.git" ]]; then
        log "Docker repo exists, pulling latest..."
        cd "$DOCKER_DIR"
        git pull --ff-only
    else
        log "Cloning Docker runtime repo..."
        git clone "$DOCKER_REPO" "$DOCKER_DIR"
        cd "$DOCKER_DIR"
    fi

    # Check for .env
    if [[ ! -f "$DOCKER_DIR/.env" ]]; then
        warn "No .env file found. Copying template..."
        cp "$DOCKER_DIR/.env.example" "$DOCKER_DIR/.env"
        err "IMPORTANT: Edit $DOCKER_DIR/.env with your secrets before starting!"
        err "Required: JWT_SECRET, API_KEY_SECRET, INITIAL_PASSWORD, STORAGE_ENCRYPTION_KEY, ANTHROPIC_AUTH_TOKEN"
        err "Generate with: openssl rand -base64 48  (for JWT_SECRET)"
        err "           openssl rand -hex 32       (for others)"
        return 1
    fi

    # Build and start
    log "Building and starting Docker containers..."
    docker compose up -d --build

    # Wait for health
    log "Waiting for OmniRoute to be healthy..."
    for i in {1..30}; do
        if docker compose exec -T firstmate curl -sf http://localhost:20128/health >/dev/null 2>&1; then
            log "OmniRoute is healthy!"
            break
        fi
        sleep 2
        [[ $i -eq 30 ]] && warn "OmniRoute health check timed out. Check logs with: docker compose logs firstmate"
    done
}

# Create Firstmate interception wrappers — auto-route through Firstmate, never block
create_firstmate_wrappers() {
    log "Creating Firstmate interception wrappers..."

    mkdir -p "$FM_HOME/bin"

    # Wrapper for Pi — routes through Firstmate, falls back to direct run
    cat > "$FM_HOME/bin/pi" <<'EOF'
#!/bin/bash
# Pi interception wrapper — routes through Firstmate automatically
# Direct execution is never blocked: Firstmate manages it when available,
# otherwise Pi still runs (with a warning).

set -euo pipefail

# Already inside a Firstmate-managed session → run the real tool directly
if [[ -n "${FIRSTMATE_SESSION:-}" ]]; then
    exec /usr/local/bin/pi.real "$@"
fi

# Route through Firstmate when the runtime is available
if command -v firstmate-spawn >/dev/null 2>&1; then
    exec firstmate-spawn pi "$@"
fi

# Firstmate unavailable — run Pi directly so the user is never blocked
echo "[firstmate] Warning: Firstmate not available, running Pi directly" >&2
exec docker exec -it -e FIRSTMATE_SESSION=1 -e FIRSTMATE_CONTAINER=1 -e FM_HOME=/home/app firstmate-pi-claude pi.real "$@"
EOF
    chmod +x "$FM_HOME/bin/pi"

    # Wrapper for Claude Code — routes through Firstmate, falls back to direct run
    cat > "$FM_HOME/bin/claude" <<'EOF'
#!/bin/bash
# Claude Code interception wrapper — routes through Firstmate automatically
# Direct execution is never blocked: Firstmate manages it when available,
# otherwise Claude Code still runs (with a warning).

set -euo pipefail

# Already inside a Firstmate-managed session → run the real tool directly
if [[ -n "${FIRSTMATE_SESSION:-}" ]]; then
    exec /usr/local/bin/claude.real "$@"
fi

# Route through Firstmate when the runtime is available
if command -v firstmate-spawn >/dev/null 2>&1; then
    exec firstmate-spawn claude "$@"
fi

# Firstmate unavailable — run Claude Code directly so the user is never blocked
echo "[firstmate] Warning: Firstmate not available, running Claude Code directly" >&2
exec docker exec -it -e FIRSTMATE_SESSION=1 -e FIRSTMATE_CONTAINER=1 -e FM_HOME=/home/app firstmate-pi-claude claude.real "$@"
EOF
    chmod +x "$FM_HOME/bin/claude"

    # Firstmate spawn helper
    cat > "$FM_HOME/bin/firstmate-spawn" <<'EOF'
#!/bin/bash
# firstmate-spawn — Spawn Pi or Claude Code via Firstmate's Docker runtime

set -euo pipefail

FM_HOME="${FM_HOME:-$HOME/.firstmate}"
DOCKER_DIR="${DOCKER_DIR:-$HOME/firstmate-pi-claude-docker}"
CONTAINER_NAME="firstmate-pi-claude"

TOOL="${1:-}"
shift || true

if [[ -z "$TOOL" ]]; then
    echo "Usage: firstmate-spawn <pi|claude> [args...]" >&2
    exit 1
fi

case "$TOOL" in
    pi)
        docker exec -it -e FIRSTMATE_SESSION=1 -e FIRSTMATE_CONTAINER=1 -e FM_HOME=/home/app "$CONTAINER_NAME" pi "$@"
        ;;
    claude)
        docker exec -it -e FIRSTMATE_SESSION=1 -e FIRSTMATE_CONTAINER=1 -e FM_HOME=/home/app "$CONTAINER_NAME" claude "$@"
        ;;
    *)
        echo "Unknown tool: $TOOL. Use 'pi' or 'claude'" >&2
        exit 1
        ;;
esac
EOF
    chmod +x "$FM_HOME/bin/firstmate-spawn"

    # Convenience aliases
    cat > "$FM_HOME/bin/fm-pi" <<'EOF'
#!/bin/bash
# fm-pi — Quick Pi access through Firstmate
exec firstmate-spawn pi "$@"
EOF
    chmod +x "$FM_HOME/bin/fm-pi"

    cat > "$FM_HOME/bin/fm-claude" <<'EOF'
#!/bin/bash
# fm-claude — Quick Claude Code access through Firstmate
exec firstmate-spawn claude "$@"
EOF
    chmod +x "$FM_HOME/bin/fm-claude"

    log "Firstmate interception wrappers created in $FM_HOME/bin"
    info "Add to PATH (put Firstmate FIRST so pi/claude route through it):"
    info "export PATH=\"$FM_HOME/bin:\$PATH\""
}

# Create Firstmate session starter
create_session_starter() {
    cat > "$FM_HOME/bin/fm-start" <<'EOF'
#!/bin/bash
# fm-start — Start a Firstmate session with full environment

set -euo pipefail

FM_HOME="${FM_HOME:-$HOME/.firstmate}"
FIRSTMATE_DIR="${FIRSTMATE_DIR:-$HOME/firstmate}"

export FM_HOME
export FIRSTMATE_DIR
export PATH="$FM_HOME/bin:$FIRSTMATE_DIR/bin:$PATH"

# Start Firstmate session
cd "$FIRSTMATE_DIR"
exec bash --init-file <(echo "source $FIRSTMATE_DIR/bin/fm-session-start.sh 2>/dev/null || true; echo 'Firstmate session ready. Use fm-pi, fm-claude, or firstmate-spawn.'")
EOF
    chmod +x "$FM_HOME/bin/fm-start"
}

# Main
main() {
    log "=========================================="
    log "Firstmate + Pi/Claude/OmniRoute Bootstrap"
    log "=========================================="

    detect_os

    # Check if running in WSL
    if grep -qi microsoft /proc/version 2>/dev/null; then
        log "WSL2 detected"
        WSL=1
    fi

    install_docker
    install_node
    install_gh

    setup_firstmate
    if ! setup_docker_runtime; then
        warn "Docker runtime setup incomplete — please edit .env and re-run"
    fi

    apply_agents_customizations
    create_firstmate_wrappers
    create_session_starter

    log "=========================================="
    log "Bootstrap complete!"
    log "=========================================="
    info ""
    info "Next steps:"
    info "1. Edit $DOCKER_DIR/.env with your secrets (if not done)"
    info "2. Restart Docker if needed: docker compose -f $DOCKER_DIR/docker-compose.yml up -d"
    info "3. Add to your shell rc file:"
    info "   export FM_HOME=\"$FM_HOME\""
    info "   export FIRSTMATE_DIR=\"$FIRSTMATE_DIR\""
    info "   export DOCKER_DIR=\"$DOCKER_DIR\""
    info "   export PATH=\"\$FM_HOME/bin:\$FIRSTMATE_DIR/bin:\$PATH\""
    info "4. Start Firstmate: fm-start"
    info "5. Use Pi: fm-pi  (or just: pi)"
    info "   Use Claude Code: fm-claude  (or just: claude)"
    info ""
    info "pi / claude now route through Firstmate automatically."
    info "Direct execution is never blocked — Firstmate manages it when available,"
    info "and pi/claude still run directly (with a warning) when it isn't."
}

main "$@"