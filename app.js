// RavanChat — client. Random 1-on-1 video chat over WebRTC.
// Signaling protocol (JSON over WebSocket, same for Node server & Worker):
//   -> {type:'find', interests:[]} | {type:'offer'|'answer', sdp}
//   -> {type:'ice', candidate} | {type:'chat', text}
//   -> {type:'next'} | {type:'report', reason} | {type:'stop'}
//   <- {type:'waiting'} | {type:'matched', initiator} | {type:'offer'|'answer'|'ice'}
//   <- {type:'chat', text} | {type:'peer-left', reason} | {type:'stats', online}
//   <- {type:'error', message}
(function () {
  "use strict";

  // ---------- config ----------
  var params = new URLSearchParams(location.search);
  var isLocal = ["localhost", "127.0.0.1", ""].indexOf(location.hostname) !== -1;
  var WS_URL = params.get("ws") ||
    window.RAVANCHAT_WS_URL ||
    (isLocal ? "ws://localhost:3000" : "");
  var ICE_SERVERS = window.RAVANCHAT_ICE_SERVERS || [{ urls: "stun:stun.l.google.com:19302" }];
  var TEST_VIDEO = params.get("testvideo") === "1";

  // ---------- dom ----------
  var $ = function (id) { return document.getElementById(id); };
  var landing = $("landing"), chatView = $("chat");
  var startBtn = $("startBtn"), textOnlyBtn = $("textOnlyBtn"), ageCheck = $("ageCheck");
  var interestsInput = $("interests"), startError = $("startError"), wsNotice = $("wsNotice");
  var localVideo = $("localVideo"), remoteVideo = $("remoteVideo");
  var placeholder = $("remotePlaceholder"), statusText = $("statusText");
  var chatLog = $("chatLog"), chatInput = $("chatInput"), sendBtn = $("sendBtn");
  var nextBtn = $("nextBtn"), stopBtn = $("stopBtn"), reportBtn = $("reportBtn");
  var muteBtn = $("muteBtn"), camBtn = $("camBtn");

  // ---------- state ----------
  var ws = null, pc = null, localStream = null;
  var mode = "idle";           // idle | waiting | connected
  var isInitiator = false;
  var myInterests = [];
  var blockedPeers = new Set(); // peer ids reported this session
  var micOn = true, camOn = true;
  var textOnly = false;

  // Small profanity filter (chat only). Extend in this list if needed.
  var BAD_WORDS = ["fuck", "shit", "bitch", "bastard", "chutiya", "madarchod", "behenchod", "gaandu", "randi", "lund", "chut", "dick", "pussy", "whore", "slut"];
  var badRe = new RegExp("\\b(" + BAD_WORDS.join("|") + ")\\b", "gi");
  function cleanText(t) {
    return String(t || "").replace(badRe, function (w) { return "*".repeat(w.length); }).slice(0, 500);
  }

  // ---------- helpers ----------
  function show(el) { el.hidden = false; }
  function hide(el) { el.hidden = true; }
  function setStatus(t) { statusText.textContent = t; }
  function showPlaceholder(t) { setStatus(t); placeholder.classList.remove("hidden"); }
  function hidePlaceholder() { placeholder.classList.add("hidden"); }
  function sysMsg(t) {
    var p = document.createElement("p");
    p.className = "sys"; p.textContent = t;
    chatLog.appendChild(p); chatLog.scrollTop = chatLog.scrollHeight;
  }
  function addMsg(who, text) {
    var d = document.createElement("div");
    d.className = "msg " + (who === "me" ? "me" : "stranger");
    var w = document.createElement("span"); w.className = "who";
    w.textContent = who === "me" ? "You" : "Stranger";
    var b = document.createElement("span"); b.textContent = text; // textContent => links stay plain text
    d.appendChild(w); d.appendChild(b);
    chatLog.appendChild(d); chatLog.scrollTop = chatLog.scrollHeight;
  }
  function showError(t) { startError.textContent = t; show(startError); }
  function clearError() { hide(startError); }

  // ---------- media ----------
  function fakeVideoTrack() {
    var c = document.createElement("canvas");
    c.width = 640; c.height = 480;
    var ctx = c.getContext("2d"), hue = 0;
    setInterval(function () {
      hue = (hue + 1) % 360;
      var g = ctx.createLinearGradient(0, 0, 640, 480);
      g.addColorStop(0, "hsl(" + hue + ",70%,45%)");
      g.addColorStop(1, "hsl(" + ((hue + 90) % 360) + ",70%,30%)");
      ctx.fillStyle = g; ctx.fillRect(0, 0, 640, 480);
      ctx.fillStyle = "#fff"; ctx.font = "bold 42px sans-serif"; ctx.textAlign = "center";
      ctx.fillText("TEST CAMERA", 320, 240);
      ctx.font = "22px sans-serif";
      ctx.fillText(new Date().toLocaleTimeString(), 320, 280);
    }, 500);
    return c.captureStream(15).getVideoTracks()[0];
  }

  async function getMedia(withVideo) {
    if (!withVideo) return null;
    if (TEST_VIDEO) {
      var track = fakeVideoTrack();
      var s = new MediaStream([track]);
      localVideo.srcObject = s;
      return s;
    }
    try {
      var s2 = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      localVideo.srcObject = s2;
      return s2;
    } catch (e) {
      sysMsg("Camera/mic not available (" + (e.name || "denied") + ") — continuing in text-only mode.");
      return null;
    }
  }

  // ---------- signaling ----------
  function connectWS() {
    return new Promise(function (resolve, reject) {
      if (!WS_URL) { reject(new Error("no-ws")); return; }
      var s = new WebSocket(WS_URL);
      var done = false;
      s.onopen = function () { done = true; ws = s; resolve(); };
      s.onerror = function () { if (!done) { done = true; reject(new Error("ws-error")); } };
      s.onclose = function () {
        if (mode !== "idle") {
          sysMsg("Connection to server lost. Click Next to try again.");
          showPlaceholder("Connection lost — click Next to reconnect");
          cleanupPeer();
          mode = "waiting";
        }
      };
      s.onmessage = function (ev) {
        var m;
        try { m = JSON.parse(ev.data); } catch (e) { return; }
        onServerMessage(m);
      };
    });
  }

  function send(obj) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function onServerMessage(m) {
    if (m.type === "stats") { $("onlineCount").textContent = m.online; return; }
    if (m.type === "waiting") { mode = "waiting"; showPlaceholder("Searching for a stranger…"); return; }
    if (m.type === "matched") {
      isInitiator = !!m.initiator;
      mode = "connected";
      sysMsg("You are now chatting with a random stranger. Say hi!");
      startPeerConnection();
      return;
    }
    if (m.type === "offer") { onRemoteOffer(m.sdp); return; }
    if (m.type === "answer") { if (pc) pc.setRemoteDescription(new RTCSessionDescription(m.sdp)).catch(function () {}); return; }
    if (m.type === "ice") {
      if (pc && m.candidate) pc.addIceCandidate(new RTCIceCandidate(m.candidate)).catch(function () {});
      return;
    }
    if (m.type === "chat") { addMsg("stranger", cleanText(m.text)); return; }
    if (m.type === "peer-left") {
      sysMsg(m.reason === "reported" ? "Stranger was reported and disconnected." : "Stranger disconnected.");
      cleanupPeer();
      mode = "waiting";
      showPlaceholder("Stranger left — finding a new one…");
      send({ type: "find", interests: myInterests });
      return;
    }
    if (m.type === "error") { sysMsg("Server: " + (m.message || "error")); return; }
  }

  // ---------- webrtc ----------
  function startPeerConnection() {
    cleanupPeer();
    pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    if (localStream) localStream.getTracks().forEach(function (t) { pc.addTrack(t, localStream); });
    pc.onicecandidate = function (e) { if (e.candidate) send({ type: "ice", candidate: e.candidate }); };
    pc.ontrack = function (e) {
      remoteVideo.srcObject = e.streams[0];
      hidePlaceholder();
    };
    pc.onconnectionstatechange = function () {
      if (pc && (pc.connectionState === "failed" || pc.connectionState === "disconnected")) {
        showPlaceholder("Connection problem — click Next for a new stranger");
      }
    };
    if (isInitiator) {
      pc.createOffer().then(function (offer) {
        return pc.setLocalDescription(offer).then(function () { send({ type: "offer", sdp: pc.localDescription }); });
      }).catch(function () { showPlaceholder("Could not start video — click Next"); });
    }
  }

  function onRemoteOffer(sdp) {
    if (!pc) startPeerConnection();
    pc.setRemoteDescription(new RTCSessionDescription(sdp)).then(function () {
      return pc.createAnswer();
    }).then(function (answer) {
      return pc.setLocalDescription(answer).then(function () { send({ type: "answer", sdp: pc.localDescription }); });
    }).catch(function () {});
  }

  function cleanupPeer() {
    if (pc) { try { pc.close(); } catch (e) {} pc = null; }
    remoteVideo.srcObject = null;
  }

  function stopLocalStream() {
    if (localStream) { localStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} }); localStream = null; }
    localVideo.srcObject = null;
  }

  // ---------- flow ----------
  function parseInterests() {
    return interestsInput.value.split(",").map(function (s) { return s.trim().toLowerCase(); })
      .filter(function (s) { return s.length > 0; }).slice(0, 5);
  }

  async function start(withVideo) {
    clearError();
    if (!ageCheck.checked) { showError("Please confirm you are 18+ first."); return; }
    if (!WS_URL) { show(wsNotice); showError("Signaling server is not configured yet (see README)."); return; }
    textOnly = !withVideo;
    myInterests = parseInterests();
    startBtn.disabled = true; textOnlyBtn.disabled = true;
    setStatus("Starting camera…");
    hide(landing); show(chatView);
    showPlaceholder("Connecting…");
    try {
      localStream = await getMedia(withVideo);
      await connectWS();
      mode = "waiting";
      showPlaceholder("Searching for a stranger…");
      send({ type: "find", interests: myInterests });
    } catch (e) {
      mode = "idle";
      show(landing); hide(chatView);
      startBtn.disabled = false; textOnlyBtn.disabled = false;
      showError(e && e.message === "ws-error" ? "Could not reach the chat server. Check WS_URL in config.js and try again." : "Could not start. Please try again.");
    }
  }

  function stopAll() {
    try { send({ type: "stop" }); } catch (e) {}
    if (ws) { try { ws.close(); } catch (e) {} ws = null; }
    cleanupPeer(); stopLocalStream();
    mode = "idle"; chatLog.innerHTML = '<p class="sys">Say hi! Be respectful. Type a message below.</p>';
    hide(chatView); show(landing);
    startBtn.disabled = false; textOnlyBtn.disabled = false;
    if (!ageCheck.checked) { startBtn.disabled = true; textOnlyBtn.disabled = true; }
  }

  // ---------- events ----------
  ageCheck.addEventListener("change", function () {
    startBtn.disabled = !ageCheck.checked;
    textOnlyBtn.disabled = !ageCheck.checked;
  });
  startBtn.addEventListener("click", function () { start(true); });
  textOnlyBtn.addEventListener("click", function () { start(false); });
  nextBtn.addEventListener("click", function () {
    if (mode === "idle") return;
    cleanupPeer();
    send({ type: "next" });
    mode = "waiting";
    showPlaceholder("Searching for a stranger…");
  });
  stopBtn.addEventListener("click", stopAll);
  reportBtn.addEventListener("click", function () {
    if (mode !== "connected") return;
    if (!confirm("Report this stranger? They will be disconnected and blocked for you.")) return;
    send({ type: "report", reason: "user report" });
    sysMsg("Reported. Finding a new stranger…");
    cleanupPeer();
    mode = "waiting";
    showPlaceholder("Searching for a stranger…");
  });
  function sendChat() {
    var t = cleanText(chatInput.value);
    if (!t || mode !== "connected") return;
    send({ type: "chat", text: t });
    addMsg("me", t);
    chatInput.value = "";
  }
  sendBtn.addEventListener("click", sendChat);
  chatInput.addEventListener("keydown", function (e) { if (e.key === "Enter") sendChat(); });
  muteBtn.addEventListener("click", function () {
    micOn = !micOn;
    if (localStream) localStream.getAudioTracks().forEach(function (t) { t.enabled = micOn; });
    muteBtn.classList.toggle("off", !micOn);
    muteBtn.textContent = micOn ? "🎙️" : "🔇";
  });
  camBtn.addEventListener("click", function () {
    camOn = !camOn;
    if (localStream) localStream.getVideoTracks().forEach(function (t) { t.enabled = camOn; });
    camBtn.classList.toggle("off", !camOn);
    camBtn.textContent = camOn ? "📷" : "🚫";
  });

  // ---------- init ----------
  if (!WS_URL) show(wsNotice);
  // Online count: ask the server once a socket opens; until then it stays "–".
})();
