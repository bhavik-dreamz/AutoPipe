# 🚀 AutoPipe — Fully Automated GitHub Actions Pipeline

One command on your server. Everything else is automatic.

## What it does

1. **Login** — Opens GitHub OAuth in browser, no password needed
2. **Select repo** — Detects local git repo or lets you pick from your list
3. **Server config** — Ask your IP, deploy path, port, runtime
4. **Env vars** — You type KEY=VALUE, it uploads them as GitHub Secrets automatically
5. **Create workflow** — Pushes `.github/workflows/autopipe-deploy.yml` directly to your repo via API
6. **Runner token** — Gets registration token from GitHub API automatically
7. **Install script** — Generates `install-runner.sh` with the real token baked in

After running, every `git push` deploys your app automatically. No manual steps.

---

## Requirements

- Node.js 18+
- Server running Ubuntu/Debian (the runner script installs everything)
- GitHub account with repo access

---

## Quick start

### On your server:

```bash
# 1. Upload autopipe (or clone/copy the folder)
scp -r autopipe/ user@your-server:~/

# 2. SSH into server
ssh user@your-server

# 3. Go into folder
cd autopipe

# 4. Install dependencies
npm install

# 5. Run it
node index.js
```

### What happens next:

```
Step 1/6 — GitHub Login

  1. Open: https://github.com/login/device
  2. Enter code: XXXX-YYYY
```

Open that URL in any browser, enter the code — done. The tool continues automatically.

```
Step 2/6 — Repository

  Detected local repo: yourname/your-app
  Use this repository? (y/n) y

Step 3/6 — Server Configuration

  Server IP or domain: 54.123.45.67
  Deploy path: (default: /var/www/your-app)
  App port: (default: 3000)
  ...

Step 4/6 — Environment Variables

  Do you have environment variables? (y/n) y
  > DATABASE_URL=postgres://...
  > JWT_SECRET=mysecret
  > (empty to stop)

Step 5/6 — Creating GitHub Workflow
  ✔ Workflow pushed to .github/workflows/autopipe-deploy.yml
  ✔ 3 secrets uploaded to GitHub

Step 6/6 — Self-Hosted Runner
  ✔ Runner registration token obtained
  ✔ install-runner.sh saved

✅ Done! Run on your server:
  bash install-runner.sh
```

---

## The generated `install-runner.sh` does:

- Updates system packages
- Installs your runtime (Node.js / Python / PHP etc.)
- Installs PM2 (process manager)
- Clones your repo into the deploy path
- Downloads the GitHub Actions runner binary
- Configures it with your real registration token
- Installs it as a **systemd service** (auto-starts on reboot)

---

## The generated workflow does on every `git push`:

```yaml
1. Checkout code
2. git pull (on the server)
3. npm install (or pip install, composer install...)
4. npm run build (if applicable)
5. pm2 restart app (or systemd restart)
6. Health check (curl localhost:PORT)
```

---

## Token stored

Your GitHub token is saved to `~/.autopipe.json` so you don't need to log in again on repeat runs.

To log out: `rm ~/.autopipe.json`

---

## Supported runtimes

| Runtime | Auto-detected from |
|---------|-------------------|
| Node.js | `package.json` |
| Python  | `requirements.txt`, `pyproject.toml` |
| PHP     | `composer.json` |
| Docker  | `Dockerfile` |
| Ruby    | `Gemfile` |
| Go      | `go.mod` |

---

## Troubleshooting

**"Failed to get runner token"** — You need admin access to the repo. Go to repo Settings → Actions → Runners and get the token manually, then paste it into `install-runner.sh`.

**"Workflow error"** — Make sure your token has `workflow` scope. Re-run `node index.js` to re-authenticate.

**Runner not showing up** — Check: `sudo journalctl -u actions.runner.* -f`
