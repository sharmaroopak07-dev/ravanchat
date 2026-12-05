// End-to-end test for the RavanChat signaling server.
// Run:  npm test   (server must be running on PORT, default 3000)
// Checks: match, offer/answer/ice relay, chat relay, next, report, stats.
"use strict";
const WebSocket = require("ws");

const URL = process.env.WS_URL || "ws://localhost:3000";
let failures = 0;
function check(name, cond) {
  console.log((cond ? "  PASS " : "  FAIL ") + name);
  if (!cond) failures++;
}

function client(name) {
  const ws = new WebSocket(URL);
  const inbox = [];
  const waiters = [];
  ws.on("message", (raw) => {
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    inbox.push(m);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(m)) { waiters[i].resolve(m); waiters.splice(i, 1); }
    }
  });
  return {
    name, ws, inbox,
    send: (o) => ws.send(JSON.stringify(o)),
    waitFor: (pred, ms) => new Promise((resolve, reject) => {
      const found = inbox.find(pred);
      if (found) return resolve(found);
      const w = { pred, resolve };
      waiters.push(w);
      setTimeout(() => {
        const i = waiters.indexOf(w);
        if (i !== -1) waiters.splice(i, 1);
        reject(new Error(name + " timed out waiting for message"));
      }, ms || 5000);
    }),
    close: () => { try { ws.close(); } catch (e) {} },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const a = client("A"), b = client("B");
  await Promise.all([
    new Promise((r) => a.ws.on("open", r)),
    new Promise((r) => b.ws.on("open", r)),
  ]);

  // stats on connect (wait for the broadcast that includes both clients)
  const stats = await a.waitFor((m) => m.type === "stats" && m.online >= 2);
  check("stats broadcast on connect (online >= 2)", stats.online >= 2);

  // 1. match
  a.send({ type: "find", interests: ["music"] });
  b.send({ type: "find", interests: ["music"] });
  const ma = await a.waitFor((m) => m.type === "matched");
  const mb = await b.waitFor((m) => m.type === "matched");
  check("both clients matched", !!ma && !!mb);
  check("exactly one initiator", (ma.initiator ? 1 : 0) + (mb.initiator ? 1 : 0) === 1);
  const initiator = ma.initiator ? a : b;
  const other = ma.initiator ? b : a;

  // 2. offer / answer / ice relay
  initiator.send({ type: "offer", sdp: { type: "offer", sdp: "fake-offer" } });
  const offer = await other.waitFor((m) => m.type === "offer");
  check("offer relayed to peer", offer.sdp && offer.sdp.sdp === "fake-offer");
  other.send({ type: "answer", sdp: { type: "answer", sdp: "fake-answer" } });
  const answer = await initiator.waitFor((m) => m.type === "answer");
  check("answer relayed to initiator", answer.sdp && answer.sdp.sdp === "fake-answer");
  initiator.send({ type: "ice", candidate: { candidate: "fake-candidate" } });
  const ice = await other.waitFor((m) => m.type === "ice");
  check("ice candidate relayed", ice.candidate && ice.candidate.candidate === "fake-candidate");

  // 3. chat relay
  initiator.send({ type: "chat", text: "hello stranger" });
  const chat = await other.waitFor((m) => m.type === "chat");
  check("chat relayed", chat.text === "hello stranger");

  // 4. next: initiator leaves, other gets peer-left, initiator re-queues
  initiator.send({ type: "next" });
  const left = await other.waitFor((m) => m.type === "peer-left");
  check("peer-left sent on next", left.reason === "next");
  const waiting = await initiator.waitFor((m) => m.type === "waiting");
  check("initiator back to waiting after next", !!waiting);

  // 5. new client C matches with waiting initiator
  const c = client("C");
  await new Promise((r) => c.ws.on("open", r));
  c.send({ type: "find", interests: [] });
  const mc = await c.waitFor((m) => m.type === "matched");
  const ma2 = await initiator.waitFor((m) => m.type === "matched" && m !== ma);
  check("waiting client re-matched with C", !!mc && !!ma2);

  // 6. report: C reports initiator -> initiator gets peer-left (reported)
  c.send({ type: "report", reason: "test" });
  const left2 = await initiator.waitFor((m) => m.type === "peer-left" && m.reason === "reported");
  check("peer-left reason=reported after report", !!left2);

  // 7. chat to nobody is dropped (no crash): initiator has no peer now
  initiator.send({ type: "chat", text: "nobody hears this" });
  await sleep(300);
  check("server still alive after unpaired chat", a.ws.readyState === 1);

  a.close(); b.close(); c.close();
  await sleep(200);
  console.log(failures === 0 ? "\nALL TESTS PASSED" : "\n" + failures + " TEST(S) FAILED");
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error("TEST ERROR:", e.message); process.exit(1); });
