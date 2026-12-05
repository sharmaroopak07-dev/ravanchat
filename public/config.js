// RavanChat configuration.
// ---------------------------------------------------------------------------
// WS_URL — address of the signaling server (WebSocket).
//   • Local testing: leave empty — the app uses ws://localhost:3000
//     when opened from localhost, and ?ws=ws://... always wins.
//   • Production: after deploying the Cloudflare Worker (see worker/),
//     set this to your Worker URL, e.g.
//     "wss://ravanchat-signaling.YOURNAME.workers.dev"
//     then redeploy the site. Until then the Start button shows a notice.
// ---------------------------------------------------------------------------
window.RAVANCHAT_WS_URL = "";

// ICE servers for WebRTC (NAT traversal).
// Google STUN is free. The OpenRelay TURN credentials below are the project's
// PUBLIC test credentials (metered.ca/openrelay) — fine for testing and light
// use. For real traffic, create a free account at metered.ca and paste your
// own TURN credentials here, otherwise the shared test TURN can be slow or
// rate-limited.
window.RAVANCHAT_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" }
];
