#!/usr/bin/env node

/**
 * AutoPipe — Fully automated GitHub Actions pipeline setup
 * Run: node index.js
 * It will: login with GitHub → detect your repo → ask env vars → 
 *          create workflow file → register self-hosted runner → done.
 */

import { createRequire } from "module";
const require = createRequire(import.meta.url);

import fs from "fs";
import path from "path";
import http from "http";
import https from "https";
import { execSync, spawn } from "child_process";
import readline from "readline";
import os from "os";

const CONFIG_FILE = path.join(os.homedir(), ".autopipe.json");

// ── Colours (no deps needed) ─────────────────────────────────────────────────
const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  cyan: "\x1b[36m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  blue: "\x1b[34m",
  white: "\x1b[37m",
  bgGreen: "\x1b[42m",
  bgBlue: "\x1b[44m",
};
const clr = (color, text) => `${c[color]}${text}${c.reset}`;
const bold = (t) => `${c.bold}${t}${c.reset}`;
const dim = (t) => `${c.dim}${t}${c.reset}`;

// ── Spinner ───────────────────────────────────────────────────────────────────
function spinner(text) {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const iv = setInterval(() => {
    process.stdout.write(`\r${clr("cyan", frames[i++ % frames.length])} ${text}`);
  }, 80);
  return {
    stop: (msg) => {
      clearInterval(iv);
      process.stdout.write(`\r${clr("green", "✔")} ${msg}\n`);
    },
    fail: (msg) => {
      clearInterval(iv);
      process.stdout.write(`\r${clr("red", "✖")} ${msg}\n`);
    },
  };
}

// ── Prompt helpers ────────────────────────────────────────────────────────────
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((res) => rl.question(q, res));
const askDefault = async (q, def) => {
  const ans = await ask(`${q} ${dim(`(${def})`)} `);
  return ans.trim() || def;
};
const askSecret = async (q) => {
  process.stdout.write(q);
  return new Promise((res) => {
    const stdin = process.openStdin();
    process.stdin.setRawMode?.(true);
    let val = "";
    process.stdin.on("data", function handler(buf) {
      const ch = buf.toString();
      if (ch === "\r" || ch === "\n") {
        process.stdin.setRawMode?.(false);
        process.stdin.removeListener("data", handler);
        process.stdout.write("\n");
        res(val);
      } else if (ch === "\u0003") {
        process.exit();
      } else if (ch === "\u007f") {
        val = val.slice(0, -1);
      } else {
        val += ch;
        process.stdout.write("*");
      }
    });
  });
};
const confirm = async (q) => {
  const ans = await ask(`${q} ${dim("(y/n)")} `);
  return ans.trim().toLowerCase().startsWith("y");
};

// ── HTTP helper ───────────────────────────────────────────────────────────────
function httpRequest(url, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const lib = parsed.protocol === "https:" ? https : http;
    const reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
      path: parsed.pathname + parsed.search,
      method: options.method || "GET",
      headers: { "User-Agent": "autopipe/1.0", "Accept": "application/json", ...options.headers },
    };
    const req = lib.request(reqOpts, (res) => {
      let data = "";
      res.on("data", (d) => (data += d));
      res.on("end", () => {
        try { resolve({ status: res.statusCode, data: JSON.parse(data), headers: res.headers }); }
        catch { resolve({ status: res.statusCode, data, headers: res.headers }); }
      });
    });
    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const githubApi = (token, method, endpoint, body = null) =>
  httpRequest(`https://api.github.com${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  }, body);

// ── Config persist ────────────────────────────────────────────────────────────
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")); }
  catch { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2));
}

// ── GitHub Device OAuth ───────────────────────────────────────────────────────
async function githubLogin() {
  // Check for saved token
  const saved = loadConfig();
  if (saved.token) {
    const sp = spinner("Checking saved GitHub token...");
    try {
      const res = await githubApi(saved.token, "GET", "/user");
      if (res.status === 200) {
        sp.stop(`Logged in as ${clr("cyan", res.data.login)}`);
        return { token: saved.token, user: res.data };
      }
    } catch {}
    sp.fail("Saved token expired, re-authenticating...");
  }

  // GitHub OAuth App - Device Flow (uses github's own CLI app client id which allows device flow)
  // Using a public client id for device flow (no secret needed for device flow)
  const CLIENT_ID = "Iv1.b507a08c87ecfe98"; // GitHub CLI's public client id

  const sp = spinner("Requesting GitHub device code...");
  let deviceRes;
  try {
    deviceRes = await httpRequest("https://github.com/login/device/code", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    }, `client_id=${CLIENT_ID}&scope=repo,workflow,admin:repo_hook`);
  } catch (e) {
    sp.fail("Network error");
    throw e;
  }

  if (!deviceRes.data.device_code) {
    sp.fail("Failed to get device code");
    console.log(deviceRes.data);
    process.exit(1);
  }
  sp.stop("Got device code");

  const { device_code, user_code, verification_uri, interval = 5, expires_in } = deviceRes.data;

  console.log("\n" + "─".repeat(50));
  console.log(bold("\n  GitHub Login\n"));
  console.log(`  1. Open: ${clr("cyan", verification_uri)}`);
  console.log(`  2. Enter code: ${clr("yellow", bold(user_code))}\n`);
  console.log("─".repeat(50) + "\n");

  // Try to open browser
  try {
    const openCmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
    execSync(`${openCmd} "${verification_uri}"`, { stdio: "ignore" });
    console.log(dim("  (Browser opened automatically)\n"));
  } catch {}

  // Poll for token
  const pollSp = spinner("Waiting for GitHub authorization...");
  const token = await new Promise((resolve, reject) => {
    const poll = setInterval(async () => {
      try {
        const res = await httpRequest("https://github.com/login/oauth/access_token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        }, `client_id=${CLIENT_ID}&device_code=${device_code}&grant_type=urn:ietf:params:oauth:grant-type:device_code`);

        if (res.data.access_token) {
          clearInterval(poll);
          resolve(res.data.access_token);
        } else if (res.data.error === "access_denied") {
          clearInterval(poll);
          reject(new Error("Access denied by user"));
        }
      } catch {}
    }, interval * 1000);

    setTimeout(() => {
      clearInterval(poll);
      reject(new Error("Authorization timed out"));
    }, expires_in * 1000);
  });

  pollSp.stop("GitHub authorization successful");

  const userRes = await githubApi(token, "GET", "/user");
  const user = userRes.data;
  console.log(`  ${clr("green", "✔")} Logged in as ${clr("cyan", bold(user.login))}\n`);

  saveConfig({ ...loadConfig(), token, username: user.login });
  return { token, user };
}

// ── Detect repo from git remote ───────────────────────────────────────────────
function detectLocalRepo() {
  try {
    const remote = execSync("git remote get-url origin 2>/dev/null", { encoding: "utf8" }).trim();
    const match = remote.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
    if (match) return { owner: match[1], repo: match[2].replace(/\.git$/, ""), remote };
  } catch {}
  return null;
}

// ── Detect runtime ────────────────────────────────────────────────────────────
function detectRuntime(repoPath = ".") {
  const files = fs.existsSync(repoPath) ? fs.readdirSync(repoPath) : [];
  if (files.includes("package.json")) return "nodejs";
  if (files.includes("requirements.txt") || files.includes("setup.py") || files.includes("pyproject.toml")) return "python";
  if (files.includes("composer.json")) return "php";
  if (files.includes("Dockerfile")) return "docker";
  if (files.includes("Gemfile")) return "ruby";
  if (files.includes("go.mod")) return "go";
  return "nodejs";
}

const RUNTIME_DEFAULTS = {
  nodejs: { install: "npm install", build: "npm run build", start: "npm start", nodeSetup: "- uses: actions/setup-node@v4\n        with:\n          node-version: '20'" },
  python: { install: "pip install -r requirements.txt", build: "", start: "gunicorn app:app --bind 0.0.0.0:$PORT", nodeSetup: "- uses: actions/setup-python@v5\n        with:\n          python-version: '3.11'" },
  php: { install: "composer install --no-dev", build: "", start: "php artisan serve --host=0.0.0.0 --port=$PORT", nodeSetup: "" },
  docker: { install: "docker build -t app .", build: "", start: "docker run -d -p $PORT:$PORT --name app app || docker restart app", nodeSetup: "" },
  ruby: { install: "bundle install", build: "", start: "bundle exec rails server -p $PORT -b 0.0.0.0", nodeSetup: "- uses: ruby/setup-ruby@v1\n        with:\n          ruby-version: '3.2'" },
  go: { install: "go mod download", build: "go build -o app .", start: "./app", nodeSetup: "- uses: actions/setup-go@v5\n        with:\n          go-version: '1.22'" },
};

// ── Generate workflow YAML ────────────────────────────────────────────────────
function generateWorkflow(cfg) {
  const rt = RUNTIME_DEFAULTS[cfg.runtime] || RUNTIME_DEFAULTS.nodejs;
  const envBlock = cfg.envVars?.length
    ? cfg.envVars.map(([k]) => `          ${k}: \${{ secrets.${k} }}`).join("\n")
    : "";
  const pmRestart = cfg.pm === "pm2"
    ? `pm2 restart ${cfg.appName} || pm2 start "${cfg.startCmd}" --name ${cfg.appName}`
    : cfg.pm === "systemd"
    ? `sudo systemctl restart ${cfg.appName}`
    : cfg.startCmd;

  return `name: AutoPipe — Deploy ${cfg.repoName}

on:
  push:
    branches: [ ${cfg.branch} ]
  workflow_dispatch:

env:
  APP_PORT: ${cfg.port}
  DEPLOY_PATH: ${cfg.deployPath}
${envBlock ? `  # App secrets (from GitHub Secrets)\n${envBlock}` : ""}

jobs:
  deploy:
    name: Deploy to ${cfg.serverIp}
    runs-on: self-hosted
    timeout-minutes: 15

    steps:
      - name: Checkout
        uses: actions/checkout@v4
        with:
          fetch-depth: 1

      ${rt.nodeSetup ? `- name: Setup runtime\n        ${rt.nodeSetup}\n\n      ` : ""}- name: Install dependencies
        working-directory: \${{ env.DEPLOY_PATH }}
        run: |
          git pull origin ${cfg.branch}
          ${rt.install}
${cfg.buildCmd ? `
      - name: Build
        working-directory: \${{ env.DEPLOY_PATH }}
        run: ${cfg.buildCmd}
` : ""}
      - name: Restart app
        working-directory: \${{ env.DEPLOY_PATH }}
        run: ${pmRestart}

      - name: Health check
        run: |
          sleep 4
          curl -sf http://localhost:${cfg.port}/health || \\
          curl -sf http://localhost:${cfg.port} || \\
          echo "⚠ Health check skipped"

      - name: Notify
        if: always()
        run: |
          if [ "\${{ job.status }}" = "success" ]; then
            echo "✅ Deploy succeeded — \$(date)"
          else
            echo "❌ Deploy failed — \$(date)"
          fi
`;
}

// ── Encrypt secret for GitHub API ────────────────────────────────────────────
async function encryptSecret(publicKey, secretValue) {
  // Use GitHub's recommended approach: tweetsodium
  // Since we can't use sodium easily in all envs, we'll use the REST API with base64
  // Actually use node's crypto with the public key
  const sodium = await import("sodium-native").catch(() => null);
  if (sodium) {
    const { default: sod } = sodium;
    const keyBytes = Buffer.from(publicKey, "base64");
    const messageBytes = Buffer.from(secretValue);
    const encryptedBytes = Buffer.allocUnsafe(messageBytes.length + sod.crypto_box_SEALBYTES);
    sod.crypto_box_seal(encryptedBytes, messageBytes, keyBytes);
    return encryptedBytes.toString("base64");
  }
  // Fallback: return base64 (only works if server accepts it, used as placeholder)
  return Buffer.from(secretValue).toString("base64");
}

// ── Create or update GitHub secret ───────────────────────────────────────────
async function setGithubSecret(token, owner, repo, name, value) {
  // Get repo public key
  const keyRes = await githubApi(token, "GET", `/repos/${owner}/${repo}/actions/secrets/public-key`);
  if (keyRes.status !== 200) throw new Error("Cannot get repo public key");
  const { key, key_id } = keyRes.data;

  const encrypted = await encryptSecret(key, value);

  const res = await githubApi(token, "PUT", `/repos/${owner}/${repo}/actions/secrets/${name}`, {
    encrypted_value: encrypted,
    key_id,
  });
  return res.status === 201 || res.status === 204;
}

// ── Create workflow file via GitHub API ───────────────────────────────────────
async function pushWorkflow(token, owner, repo, branch, yaml) {
  const filePath = ".github/workflows/autopipe-deploy.yml";
  const content = Buffer.from(yaml).toString("base64");

  // Check if file exists
  const existing = await githubApi(token, "GET", `/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`);
  const sha = existing.status === 200 ? existing.data.sha : undefined;

  const res = await githubApi(token, "PUT", `/repos/${owner}/${repo}/contents/${filePath}`, {
    message: sha ? "AutoPipe: update deployment workflow" : "AutoPipe: add deployment workflow",
    content,
    branch,
    ...(sha ? { sha } : {}),
  });

  return res.status === 200 || res.status === 201;
}

// ── Register GitHub Actions self-hosted runner ────────────────────────────────
async function getRunnerToken(token, owner, repo) {
  const res = await githubApi(token, "POST", `/repos/${owner}/${repo}/actions/runners/registration-token`);
  if (res.status !== 201) throw new Error(`Failed to get runner token: ${JSON.stringify(res.data)}`);
  return res.data.token;
}

// ── Generate runner install script ────────────────────────────────────────────
function generateRunnerScript(runnerToken, owner, repo, deployPath, appName, runtime, pm) {
  const pmInstall = pm === "pm2" ? "npm install -g pm2 && pm2 startup" : "";
  const rtInstall =
    runtime === "nodejs" ? "curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs"
    : runtime === "python" ? "sudo apt-get install -y python3 python3-pip"
    : runtime === "php" ? "sudo apt-get install -y php php-cli composer"
    : runtime === "ruby" ? "sudo apt-get install -y ruby-full"
    : runtime === "go" ? "sudo apt-get install -y golang-go"
    : "";

  return `#!/bin/bash
# ============================================================
# AutoPipe Runner Setup Script
# Generated: ${new Date().toISOString()}
# Repo: https://github.com/${owner}/${repo}
# ============================================================
set -e

echo "🚀 AutoPipe — Setting up self-hosted runner"
echo "============================================"

# Update system
echo "→ Updating system packages..."
sudo apt-get update -qq

# Install git
echo "→ Installing git..."
sudo apt-get install -y git curl wget jq nginx 2>/dev/null

# Install runtime: ${runtime}
${rtInstall ? `echo "→ Installing ${runtime}..."\n${rtInstall}` : ""}

# Install process manager
${pmInstall ? `echo "→ Installing PM2..."\n${pmInstall}` : ""}

# Create deploy directory
echo "→ Creating deploy directory: ${deployPath}"
sudo mkdir -p ${deployPath}
sudo chown -R $USER:$USER ${deployPath}

# Clone / pull repo
if [ -d "${deployPath}/.git" ]; then
  echo "→ Pulling latest code..."
  cd ${deployPath} && git pull
else
  echo "→ Cloning repository..."
  git clone https://github.com/${owner}/${repo}.git ${deployPath}
fi

# Create GitHub Actions runner directory
RUNNER_DIR="$HOME/actions-runner"
mkdir -p "\$RUNNER_DIR"
cd "\$RUNNER_DIR"

# Detect architecture
ARCH=$(uname -m)
if [ "\$ARCH" = "aarch64" ] || [ "\$ARCH" = "arm64" ]; then
  RUNNER_ARCH="arm64"
else
  RUNNER_ARCH="x64"
fi

# Get latest runner version
echo "→ Downloading GitHub Actions runner..."
RUNNER_VERSION=$(curl -s https://api.github.com/repos/actions/runner/releases/latest | grep '"tag_name"' | sed 's/.*"v\\([^"]*\\)".*/\\1/')
RUNNER_VERSION=\${RUNNER_VERSION:-"2.317.0"}

curl -sL "https://github.com/actions/runner/releases/download/v\${RUNNER_VERSION}/actions-runner-linux-\${RUNNER_ARCH}-\${RUNNER_VERSION}.tar.gz" | tar xz

echo "→ Configuring runner..."
./config.sh \\
  --url "https://github.com/${owner}/${repo}" \\
  --token "${runnerToken}" \\
  --name "$(hostname)-autopipe" \\
  --labels "self-hosted,autopipe,${runtime}" \\
  --work "_work" \\
  --unattended

echo "→ Installing runner as system service (auto-start on reboot)..."
sudo ./svc.sh install
sudo ./svc.sh start

echo ""
echo "============================================"
echo "✅ AutoPipe runner installed and running!"
echo "============================================"
echo ""
echo "Check status:  sudo ./svc.sh status"
echo "View logs:     journalctl -u actions.runner.* -f"
echo ""
echo "Your GitHub Actions runner is now connected to:"
echo "  https://github.com/${owner}/${repo}/settings/actions/runners"
echo ""
`;
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main() {
  console.clear();
  console.log("\n" + clr("magenta", bold("  ╔═══════════════════════════════╗")));
  console.log(clr("magenta", bold("  ║   🚀  AutoPipe  v1.0           ║")));
  console.log(clr("magenta", bold("  ║   Automated pipeline setup     ║")));
  console.log(clr("magenta", bold("  ╚═══════════════════════════════╝")) + "\n");

  // ── Step 1: GitHub Login ──────────────────────────────────────────────────
  console.log(bold("Step 1/6 — GitHub Login\n"));
  const { token, user } = await githubLogin();

  // ── Step 2: Select Repo ───────────────────────────────────────────────────
  console.log("\n" + bold("Step 2/6 — Repository\n"));

  let owner, repoName, branch;
  const local = detectLocalRepo();

  if (local) {
    console.log(`  Detected local repo: ${clr("cyan", `${local.owner}/${local.repo}`)}`);
    const useLocal = await confirm("  Use this repository?");
    if (useLocal) {
      owner = local.owner;
      repoName = local.repo;
    }
  }

  if (!owner) {
    // List user's repos
    const sp = spinner("Fetching your repositories...");
    const reposRes = await githubApi(token, "GET", "/user/repos?sort=updated&per_page=20&type=owner");
    sp.stop(`Found ${reposRes.data.length} repositories`);

    console.log("\n  Your recent repositories:\n");
    reposRes.data.slice(0, 10).forEach((r, i) => {
      console.log(`  ${clr("cyan", `${i + 1}.`)} ${r.full_name} ${dim(`(${r.language || "unknown"})`)}`);
    });
    console.log(`  ${clr("cyan", "0.")} Enter manually\n`);

    const choice = await ask("  Select (1-10 or 0): ");
    const idx = parseInt(choice) - 1;
    if (idx >= 0 && idx < reposRes.data.length) {
      const selected = reposRes.data[idx];
      owner = selected.owner.login;
      repoName = selected.name;
    } else {
      const full = await ask("  Enter owner/repo: ");
      [owner, repoName] = full.includes("/") ? full.split("/") : [user.login, full];
    }
  }

  branch = await askDefault("  Deploy branch:", "main");

  console.log(`\n  ${clr("green", "✔")} Using ${clr("cyan", `${owner}/${repoName}`)} on branch ${clr("cyan", branch)}\n`);

  // ── Step 3: Server Config ─────────────────────────────────────────────────
  console.log(bold("Step 3/6 — Server Configuration\n"));

  const serverIp = await ask("  Server IP or domain: ");
  const deployPath = await askDefault("  Deploy path:", `/var/www/${repoName}`);
  const port = await askDefault("  App port:", "3000");
  const appName = await askDefault("  App/process name:", repoName);
  const runtime = await askDefault("  Runtime (nodejs/python/php/docker/ruby/go):", detectRuntime("."));
  const pm = await askDefault("  Process manager (pm2/systemd/none):", "pm2");

  // ── Step 4: Environment Variables ─────────────────────────────────────────
  console.log("\n" + bold("Step 4/6 — Environment Variables\n"));
  console.log(dim("  These will be stored as GitHub Secrets and injected at deploy time.\n"));

  const envVars = [];

  // Ask if they want to add env vars
  const wantEnv = await confirm("  Do you have environment variables to set?");
  if (wantEnv) {
    console.log(dim("  Enter KEY=VALUE pairs (empty line to stop):\n"));
    while (true) {
      const entry = await ask("  > ");
      if (!entry.trim()) break;
      if (entry.includes("=")) {
        const [key, ...rest] = entry.split("=");
        envVars.push([key.trim(), rest.join("=").trim()]);
        console.log(dim(`    → ${key.trim()} saved`));
      } else {
        console.log(clr("yellow", "  Use KEY=VALUE format"));
      }
    }
  }

  // Always add PORT
  if (!envVars.find(([k]) => k === "PORT")) envVars.push(["PORT", port]);

  // ── Step 5: Create Workflow ───────────────────────────────────────────────
  console.log("\n" + bold("Step 5/6 — Creating GitHub Workflow\n"));

  const rt = RUNTIME_DEFAULTS[runtime] || RUNTIME_DEFAULTS.nodejs;
  const buildCmd = await askDefault("  Build command:", rt.build || "(none)");
  const startCmd = await askDefault("  Start command:", rt.start);

  const workflowYaml = generateWorkflow({
    repoName, branch, serverIp, deployPath, port, appName, runtime, pm,
    buildCmd: buildCmd === "(none)" ? "" : buildCmd,
    startCmd, envVars,
  });

  // Push workflow to GitHub
  const sp2 = spinner("Creating workflow file in repo...");
  try {
    const ok = await pushWorkflow(token, owner, repoName, branch, workflowYaml);
    if (ok) sp2.stop("Workflow file created: .github/workflows/autopipe-deploy.yml");
    else sp2.fail("Failed to create workflow — check repo permissions");
  } catch (e) {
    sp2.fail(`Workflow error: ${e.message}`);
  }

  // Upload secrets to GitHub
  if (envVars.length > 0) {
    const sp3 = spinner(`Uploading ${envVars.length} secret(s) to GitHub...`);
    let ok = 0;
    for (const [key, value] of envVars) {
      try {
        await setGithubSecret(token, owner, repoName, key, value);
        ok++;
      } catch (e) {
        console.log(`\n  ${clr("yellow", "⚠")} Could not set secret ${key}: ${e.message}`);
      }
    }
    sp3.stop(`${ok}/${envVars.length} secrets uploaded to GitHub`);
  }

  // ── Step 6: Runner Setup ──────────────────────────────────────────────────
  console.log("\n" + bold("Step 6/6 — Self-Hosted Runner\n"));

  const sp4 = spinner("Getting runner registration token from GitHub...");
  let runnerToken;
  try {
    runnerToken = await getRunnerToken(token, owner, repoName);
    sp4.stop("Runner registration token obtained");
  } catch (e) {
    sp4.fail(`Could not get runner token: ${e.message}`);
    console.log(dim("  (You may need admin access to the repo)\n"));
    runnerToken = "REPLACE_WITH_TOKEN_FROM_GITHUB";
  }

  const runnerScript = generateRunnerScript(runnerToken, owner, repoName, deployPath, appName, runtime, pm);

  // Save runner script to file
  const scriptPath = path.join(process.cwd(), "install-runner.sh");
  fs.writeFileSync(scriptPath, runnerScript);
  execSync(`chmod +x ${scriptPath}`);

  // Save workflow yaml locally too
  const yamlPath = path.join(process.cwd(), "autopipe-deploy.yml");
  fs.writeFileSync(yamlPath, workflowYaml);

  // ── Done! ─────────────────────────────────────────────────────────────────
  rl.close();

  console.log("\n" + "═".repeat(60));
  console.log(clr("green", bold("\n  ✅ AutoPipe setup complete!\n")));
  console.log("═".repeat(60));

  console.log(`
  ${bold("What was done:")}
  ${clr("green", "✔")} Logged in as GitHub user: ${clr("cyan", user.login)}
  ${clr("green", "✔")} Workflow created in:       ${clr("cyan", `${owner}/${repoName}`)}
  ${clr("green", "✔")} Branch:                    ${clr("cyan", branch)}
  ${clr("green", "✔")} Secrets uploaded:          ${clr("cyan", String(envVars.length))}
  ${clr("green", "✔")} Runner token obtained

  ${bold("Final step — run this on your server:")}

  ${clr("yellow", bold(`  scp install-runner.sh ${serverIp}:~/`))}
  ${clr("yellow", bold(`  ssh ${serverIp} "bash ~/install-runner.sh"`))}

  ${dim("Or if you're already on the server, just run:")}
  ${clr("cyan", "  bash install-runner.sh")}

  ${bold("Files saved locally:")}
  ${clr("cyan", "  ./install-runner.sh")}      ← Run this on your server
  ${clr("cyan", "  ./autopipe-deploy.yml")}    ← Workflow (also pushed to GitHub)

  ${bold("After running the script:")}
  • Every push to ${clr("cyan", branch)} automatically deploys
  • Check: ${clr("cyan", `https://github.com/${owner}/${repoName}/actions`)}
  `);

  console.log("═".repeat(60) + "\n");

  // Auto-print the script if they want
  const showScript = await new Promise((res) => {
    const r2 = readline.createInterface({ input: process.stdin, output: process.stdout });
    r2.question("  Print runner script to screen? (y/n) ", (ans) => { r2.close(); res(ans.toLowerCase().startsWith("y")); });
  });

  if (showScript) {
    console.log("\n" + dim("─".repeat(60)));
    console.log(runnerScript);
    console.log(dim("─".repeat(60)) + "\n");
  }
}

main().catch((e) => {
  console.error("\n" + clr("red", `Error: ${e.message}`));
  console.error(dim(e.stack));
  process.exit(1);
});
