// RavanChat signaling server — Cloudflare Worker + Durable Object.
// Same JSON protocol as server/ (Node.js). One Durable Object ("Matcher")
// holds the waiting queue and pairs; clients connect by WebSocket.
//
// Deploy (needs a Cloudflare account, free tier is enough):
//   cd worker && npx wrangler deploy
// The Worker URL becomes the production WS_URL in public/config.js,
// e.g. wss://ravanchat-signaling.YOURNAME.workers.dev
// Local dev:  npx wrangler dev   (then open the site with ?ws=ws://localhost:8787)
"use strict";

const REPORT_LIMIT = 3;
const FIND_COOLDOWN_MS = 1500;

// ---------- Matcher Durable Object ----------
export class Matcher {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sockets = new Map(); // id -> WebSocket
    this.waiting = [];        // [{ id, interests, since }]
    this.pairs = new Map();   // id -> peer id
    this.reportCount = new Map();
    this.banned = new Set();
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("RavanChat signaling. Connect with a WebSocket client.", { status: 200 });
    }
    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    const id = crypto.randomUUID();
    this.state.acceptWebSocket(server);
    server.serializeAttachment({ id, interests: [], blocked: [], lastFind: 0 });
    this.sockets.set(id, server);
    this.send(server, { type: "stats", online: this.sockets.size });
    this.broadcastStats();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    let m;
    try { m = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)); } catch (e) { return; }
    if (!m || typeof m.type !== "string") return;
    const me = ws.deserializeAttachment();
    if (!me) return;

    switch (m.type) {
      case "find": {
        if (this.banned.has(me.id)) { this.send(ws, { type: "error", message: "You were reported too many times and are blocked for now." }); return; }
        const now = Date.now();
        if (now - (me.lastFind || 0) < FIND_COOLDOWN_MS) return;
        me.lastFind = now;
        me.interests = Array.isArray(m.interests)
          ? m.interests.map((s) => String(s).toLowerCase().trim()).filter(Boolean).slice(0, 5)
          : [];
        ws.serializeAttachment(me);
        this.tryMatch(me.id);
        break;
      }
      case "offer":
      case "answer":
      case "ice": {
        const peerId = this.pairs.get(me.id);
        const peer = peerId && this.sockets.get(peerId);
        if (!peer) return;
        if (m.type === "ice") this.send(peer, { type: "ice", candidate: m.candidate });
        else this.send(peer, { type: m.type, sdp: m.sdp });
        break;
      }
      case "chat": {
        const peerId = this.pairs.get(me.id);
        const peer = peerId && this.sockets.get(peerId);
        if (!peer) return;
        const text = String(m.text || "").slice(0, 500);
        if (text) this.send(peer, { type: "chat", text });
        break;
      }
      case "next": {
        if (this.banned.has(me.id)) return;
        this.unpair(me.id, "next");
        me.lastFind = 0;
        ws.serializeAttachment(me);
        this.tryMatch(me.id);
        break;
      }
      case "report": {
        const peerId = this.pairs.get(me.id);
        if (!peerId) return;
        me.blocked.push(peerId);
        ws.serializeAttachment(me);
        const n = (this.reportCount.get(peerId) || 0) + 1;
        this.reportCount.set(peerId, n);
        this.unpair(me.id, "reported");
        if (n >= REPORT_LIMIT) {
          this.banned.add(peerId);
          const peer = this.sockets.get(peerId);
          if (peer) {
            this.send(peer, { type: "error", message: "You were reported by multiple people and are blocked for now." });
            try { peer.close(1008, "banned"); } catch (e) {}
          }
        }
        me.lastFind = 0;
        ws.serializeAttachment(me);
        this.tryMatch(me.id);
        break;
      }
      case "stop": {
        this.unpair(me.id, "left");
        break;
      }
      default:
        break;
    }
  }

  async webSocketClose(ws, code, reason, wasClean) {
    const me = ws.deserializeAttachment();
    if (me) {
      this.unpair(me.id, "left");
      this.sockets.delete(me.id);
      this.broadcastStats();
    }
  }

  async webSocketError(ws, error) {
    const me = ws.deserializeAttachment();
    if (me) {
      this.unpair(me.id, "left");
      this.sockets.delete(me.id);
      this.broadcastStats();
    }
  }

  // ---------- helpers ----------
  send(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch (e) {}
  }

  broadcastStats() {
    const online = this.sockets.size;
    for (const ws of this.sockets.values()) this.send(ws, { type: "stats", online });
  }

  removeFromQueue(id) {
    const i = this.waiting.findIndex((w) => w.id === id);
    if (i !== -1) this.waiting.splice(i, 1);
  }

  unpair(id, reason) {
    const peerId = this.pairs.get(id);
    if (peerId) {
      this.pairs.delete(id);
      this.pairs.delete(peerId);
      const peer = this.sockets.get(peerId);
      if (peer) {
        // Let the peer re-find immediately: their client auto re-queues on
        // peer-left, and the find cooldown must not swallow that re-find.
        const peerData = peer.deserializeAttachment();
        if (peerData) { peerData.lastFind = 0; peer.serializeAttachment(peerData); }
        this.send(peer, { type: "peer-left", reason: reason || "left" });
      }
    }
    this.removeFromQueue(id);
  }

  sharesInterest(a, b) {
    if (!a.length || !b.length) return false;
    const set = new Set(a);
    return b.some((x) => set.has(x));
  }

  tryMatch(id) {
    if (this.pairs.has(id)) return;
    this.removeFromQueue(id);
    const me = this.sockets.get(id).deserializeAttachment();
    let idx = -1;
    for (let i = 0; i < this.waiting.length; i++) {
      const w = this.waiting[i];
      const other = this.sockets.get(w.id);
      if (!other || w.id === id) continue;
      const otherData = other.deserializeAttachment();
      if (me.blocked.includes(w.id) || (otherData && otherData.blocked.includes(id))) continue;
      if (this.sharesInterest(me.interests, w.interests)) { idx = i; break; }
    }
    if (idx === -1) {
      for (let i = 0; i < this.waiting.length; i++) {
        const w = this.waiting[i];
        const other = this.sockets.get(w.id);
        if (!other || w.id === id) continue;
        const otherData = other.deserializeAttachment();
        if (me.blocked.includes(w.id) || (otherData && otherData.blocked.includes(id))) continue;
        idx = i; break;
      }
    }
    if (idx === -1) {
      this.waiting.push({ id, interests: me.interests, since: Date.now() });
      this.send(this.sockets.get(id), { type: "waiting" });
      return;
    }
    const other = this.waiting.splice(idx, 1)[0];
    this.pairs.set(id, other.id);
    this.pairs.set(other.id, id);
    this.send(this.sockets.get(other.id), { type: "matched", initiator: true });
    this.send(this.sockets.get(id), { type: "matched", initiator: false });
    this.broadcastStats();
  }
}

// ---------- Worker entry ----------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response("ok", { status: 200 });
    }
    // All WebSocket connections go to the single global Matcher instance.
    const id = env.MATCHER.idFromName("global");
    const stub = env.MATCHER.get(id);
    return stub.fetch(request);
  },
};
