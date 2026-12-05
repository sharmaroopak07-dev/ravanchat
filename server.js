// RavanChat signaling server (Node.js).
// Plain WebSocket, JSON protocol — identical to worker/ (Cloudflare).
//
//   Client -> Server:
//     {type:'find', interests:[]}   join the matching queue
//     {type:'offer'|'answer', sdp}  WebRTC SDP, relayed to the paired peer
//     {type:'ice', candidate}       ICE candidate, relayed to the paired peer
//     {type:'chat', text}           text message, relayed to the paired peer
//     {type:'next'}                 drop current peer, find a new one
//     {type:'report', reason}       report peer, disconnect + block them
//     {type:'stop'}                 leave the queue / end the chat
//   Server -> Client:
//     {type:'waiting'} | {type:'matched', initiator}
//     {type:'offer'|'answer'|'ice'|'chat'} (relayed)
//     {type:'peer-left', reason} | {type:'stats', online} | {type:'error', message}
//
// Run:  npm install && npm start   (PORT env, default 3000)
// Deploy: Railway / Render / any VPS — one command, no database.
"use strict";

const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = parseInt(process.env.PORT || "3000", 10);
const REPORT_LIMIT = 3;      // reports against one peer -> that peer is banned (session)
const FIND_COOLDOWN_MS = 1500;

const server = http.createServer((req, res) => {
  if (req.url === "/health") { res.writeHead(200); res.end("ok"); return; }
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("RavanChat signaling server. Connect with a WebSocket client.\n");
});
const wss = new WebSocketServer({ server });

// --- state ---
const clients = new Set();            // all connected sockets
const waiting = [];                   // queue: { ws, interests, since }
const pairs = new Map();              // ws -> peer ws
const reportCount = new Map();        // peer id -> number of reports
const banned = new Set();             // peer ids banned this session
// per-socket data stored on the socket object itself

function send(ws, obj) {
  if (ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (e) {} }
}

function broadcastStats() {
  const online = clients.size;
  for (const c of clients) send(c, { type: "stats", online });
}

function removeFromQueue(ws) {
  const i = waiting.findIndex((w) => w.ws === ws);
  if (i !== -1) waiting.splice(i, 1);
}

function unpair(ws, reason) {
  const peer = pairs.get(ws);
  if (peer) {
    pairs.delete(ws);
    pairs.delete(peer);
    // Let the peer re-find immediately: their client auto re-queues on
    // peer-left, and the find cooldown must not swallow that re-find.
    peer.lastFind = 0;
    send(peer, { type: "peer-left", reason: reason || "left" });
  }
  removeFromQueue(ws);
}

function sharesInterest(a, b) {
  if (!a.length || !b.length) return false;
  const set = new Set(a);
  return b.some((x) => set.has(x));
}

function tryMatch(ws) {
  if (pairs.has(ws)) return;
  removeFromQueue(ws);
  // Prefer a waiting peer who shares an interest and is not blocked either way.
  let idx = -1;
  for (let i = 0; i < waiting.length; i++) {
    const w = waiting[i];
    if (w.ws === ws) continue;
    if (ws.blocked.has(w.ws.id) || w.ws.blocked.has(ws.id)) continue;
    if (sharesInterest(ws.interests, w.interests)) { idx = i; break; }
  }
  if (idx === -1) {
    for (let i = 0; i < waiting.length; i++) {
      const w = waiting[i];
      if (w.ws === ws) continue;
      if (ws.blocked.has(w.ws.id) || w.ws.blocked.has(ws.id)) continue;
      idx = i; break;
    }
  }
  if (idx === -1) {
    waiting.push({ ws, interests: ws.interests, since: Date.now() });
    send(ws, { type: "waiting" });
    return;
  }
  const other = waiting.splice(idx, 1)[0].ws;
  pairs.set(ws, other);
  pairs.set(other, ws);
  // The earlier waiter becomes the initiator (stable, either side works).
  send(other, { type: "matched", initiator: true });
  send(ws, { type: "matched", initiator: false });
  broadcastStats();
}

function handleMessage(ws, raw) {
  let m;
  try { m = JSON.parse(raw.toString()); } catch (e) { return; }
  if (!m || typeof m.type !== "string") return;

  switch (m.type) {
    case "find": {
      if (banned.has(ws.id)) { send(ws, { type: "error", message: "You were reported too many times and are blocked for now." }); return; }
      const now = Date.now();
      if (now - (ws.lastFind || 0) < FIND_COOLDOWN_MS) return;
      ws.lastFind = now;
      ws.interests = Array.isArray(m.interests)
        ? m.interests.map((s) => String(s).toLowerCase().trim()).filter(Boolean).slice(0, 5)
        : [];
      tryMatch(ws);
      break;
    }
    case "offer":
    case "answer":
    case "ice": {
      const peer = pairs.get(ws);
      if (!peer) return;
      if (m.type === "ice") send(peer, { type: "ice", candidate: m.candidate });
      else send(peer, { type: m.type, sdp: m.sdp });
      break;
    }
    case "chat": {
      const peer = pairs.get(ws);
      if (!peer) return;
      const text = String(m.text || "").slice(0, 500);
      if (text) send(peer, { type: "chat", text });
      break;
    }
    case "next": {
      if (banned.has(ws.id)) return;
      unpair(ws, "next");
      ws.lastFind = 0; // allow immediate re-find
      tryMatch(ws);
      break;
    }
    case "report": {
      const peer = pairs.get(ws);
      if (!peer) return;
      ws.blocked.add(peer.id);
      const n = (reportCount.get(peer.id) || 0) + 1;
      reportCount.set(peer.id, n);
      unpair(ws, "reported");
      if (n >= REPORT_LIMIT) {
        banned.add(peer.id);
        send(peer, { type: "error", message: "You were reported by multiple people and are blocked for now." });
        try { peer.close(); } catch (e) {}
      }
      ws.lastFind = 0;
      tryMatch(ws);
      break;
    }
    case "stop": {
      unpair(ws, "left");
      break;
    }
    default:
      break;
  }
}

wss.on("connection", (ws) => {
  ws.id = crypto.randomUUID ? crypto.randomUUID() : ("u" + Math.random().toString(36).slice(2));
  ws.interests = [];
  ws.blocked = new Set();
  ws.lastFind = 0;
  ws.isAlive = true;
  clients.add(ws);
  send(ws, { type: "stats", online: clients.size });
  broadcastStats();

  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (raw) => handleMessage(ws, raw));
  ws.on("close", () => {
    unpair(ws, "left");
    clients.delete(ws);
    broadcastStats();
  });
  ws.on("error", () => {});
});

// Heartbeat: drop dead sockets every 30s.
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
}, 30000);

server.listen(PORT, () => {
  console.log("RavanChat signaling server listening on port " + PORT);
});
