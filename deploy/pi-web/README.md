# Pi web deploy (`pi-web` branch)

This folder is the **Pi-hosted browser** path for Command Center. Desktop Tauri stays on `main`. Future web/Pi changes merge into **`pi-web`**, then deploy to `rpiserver`.

Public URL: **https://command.natelaero.com/**  
Landing menu on **natelaero.com** opens it in a popup (same pattern as Scanner).

## Auth model

| Action | Gate |
|--------|------|
| View the board | **Open** (no password) |
| Settings / Edit layout / create board | **App unlock** → `POST /api/unlock` checks `CC_WEB_UNLOCK_PASSWORD` (same shared password as `/secure/`: user `nlaero`) |
| Optional nginx basic auth | Same htpasswd as `/secure/` can also authorize `PUT /api/board` (`Authorization: Basic …`) |

Unlock issues a short-lived Bearer token (browser `sessionStorage`). Viewing never needs it. Board state is shared on the Pi at `data/board.json` (`GET` public, `PUT` unlock required).

This is **not** the full multi-user auth-server (`command-center-auth` / `multi-user` branch). It is the simplest browser path for a public display.

## Branch workflow

```text
main  (desktop Tauri)
  └─ merge selected UI/source fixes → pi-web
pi-web  (Vite PI build + deploy/pi-web)
  └─ build + rsync/ssh → rpiserver /opt/command-center-web
```

1. Land web-facing changes on **`pi-web`** (PR into `pi-web`, or merge from `main` when safe).
2. On a build machine (or the Pi):

```bash
git fetch origin
git checkout pi-web
git pull origin pi-web
npm ci
VITE_PI_WEB=true npm run build
```

3. Deploy static + server (from repo root):

```bash
# example: copy to Pi
rsync -a --delete dist/ deploy/pi-web/server.mjs deploy/pi-web/penndot-proxy.mjs \
  deploy/pi-web/tomtom-flow.mjs deploy/pi-web/tomtom-flow-server.mjs \
  deploy/pi-web/command-center-web.service \
  nlaero@10.0.0.85:/tmp/cc-web-stage/
# on Pi: install into /opt/command-center-web and restart unit (see below)
```

Or clone on the Pi at `/opt/command-center-web/src` and build there (Node 20+).

## First-time Pi setup

```bash
sudo apt install -y nodejs npm
sudo mkdir -p /opt/command-center-web/dist /opt/command-center-web/data
sudo chown -R nlaero:nlaero /opt/command-center-web

# password file (same shared login password; do not commit)
echo 'CC_WEB_UNLOCK_PASSWORD=…' | sudo tee /etc/command-center-web.env
sudo chmod 600 /etc/command-center-web.env

# PennDOT event feed, optional. Put the names in that same env file.
# Leave the values unset in git:
#   CC_PENNDOT_USERNAME
#   CC_PENNDOT_PASSWORD
# When both are set, Traffic and PennDOT events use that account and the
# add-panel form does not ask for a username or password. The server sends
# the account only to /liveEvents, /plannedEvents, and /winterConditions
# on eventsdata.dot.pa.gov. Public 511PA camera stills do not use it.

# TomTom road speed, optional. Put the name in that same env file.
# Leave the value unset in git:
#   CC_TOMTOM_KEY
# The server reads it for /api/traffic-flow. The browser never sends a key.
# A request is sent only when that lat/lon and distance match a traffic panel
# already saved on the board. Any other place is refused and is not counted.
# Do not set Environment=CC_TOMTOM_KEY in the systemd unit.

# place dist/, server.mjs, penndot-proxy.mjs, tomtom-flow.mjs, and tomtom-flow-server.mjs under /opt/command-center-web/
sudo cp deploy/pi-web/command-center-web.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now command-center-web

# nginx vhost (see nginx-command.natelaero.com.conf) + reload
sudo nginx -t && sudo systemctl reload nginx
```

Do **not** touch `cs-transfer-tracker`. Keep `rdio-scanner`, Trunk, WireGuard, and `cloudflared` running.

## Cloudflare

Add hostname **`command.natelaero.com`** on tunnel `rpiserver-natelaero`:

- Origin: `http://127.0.0.1:80`
- HTTP Host header: `command.natelaero.com`
- DNS CNAME → `6c0faa72-9268-4f06-affa-efd955c68fa2.cfargotunnel.com` (proxied)

## Health

```bash
systemctl status command-center-web --no-pager
curl -s http://127.0.0.1:5850/api/health
curl -sI -H 'Host: command.natelaero.com' http://127.0.0.1/
curl -sI https://command.natelaero.com/
```

## Desktop safety

`VITE_PI_WEB` is **off** for normal `npm run build` / Tauri. Only the Pi deploy build sets it. Tauri invoke paths are unchanged.
