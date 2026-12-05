# 👹 RavanChat — Random Video Chat with Strangers

Omegle-style 1-on-1 live video chat. No account, no recording, 18+ only.
Video is peer-to-peer (WebRTC); a small signaling server only introduces
two strangers and relays the connection handshake + text chat.

## Features

- Random matching with a waiting queue (optional shared interests)
- Live video + audio (WebRTC), text chat side-by-side
- **Next** (new stranger), **Stop**, **Report** (disconnect + block)
- 18+ age gate, profanity filter on chat, links shown as plain text
- Report abuse protection: 3 reports against one user blocks them
- Live "online" counter
- Works without a camera too (text-only mode)
- `?testvideo=1` — fake animated camera, for testing without a camera

## How it works (3 parts)

| Part | Folder | What it does |
|---|---|---|
| Frontend (static site) | `public/` | Landing page + video chat UI. Deploy to Cloudflare Pages. |
| Signaling server (Node.js) | `server/` | Matches strangers, relays SDP/ICE/chat. Run locally or on Railway / Render / any VPS. |
| Signaling Worker (Cloudflare) | `worker/` | Same protocol as a Cloudflare Worker + Durable Object. The production path — free tier is enough. |

The frontend and both signaling backends speak the **same JSON protocol**
over WebSocket, so you can swap backends without touching the frontend.

## Quick start (on your own computer)

```bash
# 1. Start the signaling server
cd server
npm install
npm start          # listens on http://localhost:3000

# 2. Open the site (any static server, or just open the file)
cd ../public
python3 -m http.server 8080

# 3. Open two tabs: http://localhost:8080/
#    Tick 18+, click "Start Video Chat" in both — they match each other.
#    No camera? Add ?testvideo=1 to the URL for a fake camera.
```

Run the signaling tests: `cd server && npm test` (12 checks, all must pass).

## Deploy — production (free)

### Step 1 — Frontend → Cloudflare Pages

1. Upload this whole project to a GitHub repo.
2. Cloudflare Dashboard → **Workers & Pages → Create → Pages → Connect to Git**.
3. Pick the repo. Settings:
   - **Framework preset:** None
   - **Build command:** *(empty)*
   - **Build output directory:** `public`
4. Deploy. You get `https://ravanchat.pages.dev` (rename the project to
   `ravanchat` to get that exact address).

### Step 2 — Signaling → Cloudflare Worker

```bash
cd worker
npx wrangler login      # one-time, opens Cloudflare in your browser
npx wrangler deploy     # prints your Worker URL
```

### Step 3 — Connect them

1. Open `public/config.js`, set:
   `window.RAVANCHAT_WS_URL = "wss://ravanchat-signaling.YOURNAME.workers.dev";`
   (use the exact URL `wrangler deploy` printed).
2. Commit + push — Pages redeploys automatically in 1–2 minutes.
3. Done. Open the site in two browsers/tabs and chat.

> **Alternative:** instead of the Worker, deploy `server/` to
> [Railway](https://railway.app) or [Render](https://render.com) (free tier,
> `npm install && npm start`, port from `PORT` env) and put that
> `wss://…` URL in `config.js`. Same result.

## Video connections (STUN / TURN)

Most users connect directly (STUN only). Users behind strict NATs need a
TURN relay. `config.js` already includes:

- Google STUN (`stun.l.google.com:19302`) — free
- OpenRelay TURN (`openrelay.metered.ca:80/443`, public test credentials)

⚠️ The OpenRelay credentials in `config.js` are the project's **public test
credentials** — fine for testing and light use. For real traffic, create a
free account at https://www.metered.ca/tools/openrelay/ and paste your own
TURN username/credential into `config.js`. If video fails for some users
but text chat works, TURN is the first thing to check.

## Safety & moderation (read this)

- The site is **18+ only** (checkbox gate on the landing page). Add a real
  age check / ID check later if you want stricter control.
- **Report** disconnects + blocks the reported person for the reporter, and
  3 reports from different people block that user from matching at all.
- Nothing is recorded by the servers: video is peer-to-peer, text chat is
  only relayed, never stored. The servers keep no logs of chat content.
- Random-stranger video chat attracts misuse — that is why Omegle shut down
  in Nov 2023. For a public launch, add: real moderation (e.g. an image
  check on video snapshots), a blocklist, and a way for users to contact
  you about abuse. This v1 is a working foundation, not a finished
  public-safety system.

## Protocol (for developers)

JSON messages over one WebSocket. `find`, `offer`, `answer`, `ice`,
`chat`, `next`, `report`, `stop` from the client; `waiting`, `matched`,
`offer`, `answer`, `ice`, `chat`, `peer-left`, `stats`, `error` from the
server. See `server/server.js` (commented) and `public/app.js`.

## Files

```
public/            index.html, styles.css, app.js, config.js
server/            server.js, package.json, test/test-client.js
worker/            src/index.js (Matcher Durable Object), wrangler.toml, package.json
README.md          this file
```

Built by RavanIsBack (Muse) — v1.0, Dec 2026.
