const params = new URLSearchParams(location.search);
const code = (params.get("code") || "").trim().toUpperCase();
const socket = io();
const messages = document.getElementById("messages");
const memberList = document.getElementById("memberList");
const voiceMembers = document.getElementById("voiceMembers");
const voiceEmpty = document.getElementById("voiceEmpty");
const joinVoiceButton = document.getElementById("joinVoiceButton");
const muteButton = document.getElementById("muteButton");
const leaveVoiceButton = document.getElementById("leaveVoiceButton");
const voiceStatus = document.getElementById("voiceStatus");
const sharedFiles = document.getElementById("sharedFiles");
const fileInput = document.getElementById("fileInput");

let myUsername = "";
let localStream = null;
let inVoice = false;
let muted = false;
let roomStarted = false;
let audioContext = null;
let analyser = null;
let analyserFrame = null;
let speakingNow = false;
const speakingPeers = new Set();
const peers = new Map();
const pendingCandidates = new Map();
const audioElements = new Map();

let rtcConfig = {
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }]
};

async function loadRtcConfig() {
  const response = await fetch("/api/rtc-config", {
    credentials: "same-origin",
    cache: "no-store"
  });
  const data = await response.json();
  if (!response.ok || !data.success || !Array.isArray(data.iceServers)) {
    throw new Error(data.message || "دریافت تنظیمات ارتباط صوتی انجام نشد.");
  }
  rtcConfig = { iceServers: data.iceServers };
}

function addMessage(data) {
  const empty = messages.querySelector(".welcome");
  if (empty) empty.remove();
  const item = document.createElement("article");
  item.className = "message" + (data.username === myUsername ? " mine" : "");
  const name = document.createElement("strong");
  name.textContent = data.username || "کاربر";
  const body = document.createElement("p");
  body.textContent = data.message;
  const time = document.createElement("time");
  time.textContent = new Date(data.time || Date.now()).toLocaleTimeString("fa-IR", {
    hour: "2-digit", minute: "2-digit"
  });
  item.append(name, body, time);
  messages.appendChild(item);
  messages.scrollTop = messages.scrollHeight;
}

function renderMembers(members) {
  memberList.replaceChildren();
  members.forEach(member => {
    const row = document.createElement("div");
    row.className = "member";
    const avatar = document.createElement("span");
    avatar.className = "avatar";
    avatar.textContent = (member.username || "?").slice(0, 1).toUpperCase();
    const label = document.createElement("span");
    label.textContent = member.username;
    row.append(avatar, label);
    memberList.appendChild(row);
  });
}

function renderVoiceMembers(list) {
  voiceMembers.replaceChildren();
  voiceEmpty.hidden = list.length > 0;
  list.forEach(member => {
    const card = document.createElement("div");
    card.className = "voice-user" + (speakingPeers.has(member.id) ? " speaking" : "");
    card.dataset.peerId = member.id;
    const avatar = document.createElement("div");
    avatar.className = "voice-avatar";
    avatar.textContent = (member.username || "?").slice(0, 1).toUpperCase();
    const name = document.createElement("strong");
    name.textContent = member.username + (member.id === socket.id ? " (شما)" : "");
    const state = document.createElement("small");
    state.className = "mic-state";
    state.textContent = member.muted ? "میکروفون بسته" : "میکروفون فعال";
    card.append(avatar, name, state);
    voiceMembers.appendChild(card);
  });
}

function stopSpeakingMeter() {
  if (analyserFrame) cancelAnimationFrame(analyserFrame);
  analyserFrame = null;
  speakingNow = false;
  if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
  }
  analyser = null;
  speakingPeers.delete(socket.id);
  const ownCard = voiceMembers.querySelector(`[data-peer-id="${CSS.escape(socket.id || "")}"]`);
  if (ownCard) ownCard.classList.remove("speaking");
}

function startSpeakingMeter() {
  if (!localStream || !window.AudioContext) return;
  try {
    audioContext = new AudioContext();
    const source = audioContext.createMediaStreamSource(localStream);
    analyser = audioContext.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);

    const tick = () => {
      if (!analyser || !inVoice || muted) {
        speakingNow = false;
      } else {
        analyser.getByteTimeDomainData(samples);
        let sum = 0;
        for (const sample of samples) {
          const centered = (sample - 128) / 128;
          sum += centered * centered;
        }
        const rms = Math.sqrt(sum / samples.length);
        const next = rms > 0.035;
        if (next !== speakingNow) {
          speakingNow = next;
          if (next) speakingPeers.add(socket.id);
          else speakingPeers.delete(socket.id);
          socket.emit("voice-speaking", { speaking: next });
          const ownCard = voiceMembers.querySelector(`[data-peer-id="${CSS.escape(socket.id || "")}"]`);
          if (ownCard) ownCard.classList.toggle("speaking", next);
        }
      }
      analyserFrame = requestAnimationFrame(tick);
    };
    tick();
  } catch (error) {
    console.warn("Audio activity meter unavailable:", error);
  }
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderFile(file) {
  const row = document.createElement("div");
  row.className = "shared-file";
  const icon = document.createElement("span");
  icon.textContent = "📎";
  const link = document.createElement("a");
  link.href = file.url;
  link.textContent = `${file.name} — ${file.username}`;
  link.target = "_blank";
  link.rel = "noopener";
  const size = document.createElement("small");
  size.textContent = formatFileSize(file.size);
  row.append(icon, link, size);
  sharedFiles.prepend(row);
}

async function uploadSelectedFile(file) {
  if (!file || !code) return;
  if (file.size > 10 * 1024 * 1024) {
    alert("حجم فایل نباید بیشتر از ۱۰ مگابایت باشد.");
    fileInput.value = "";
    return;
  }
  const form = new FormData();
  form.append("file", file);
  voiceStatus.textContent = "در حال آپلود فایل...";
  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(code)}/files`, {
      method: "POST",
      body: form,
      credentials: "same-origin"
    });
    const data = await response.json();
    if (!response.ok || !data.success) throw new Error(data.message || "آپلود فایل انجام نشد.");
    voiceStatus.textContent = "فایل با موفقیت ارسال شد.";
  } catch (error) {
    alert(error.message || "آپلود فایل انجام نشد.");
    voiceStatus.textContent = "آپلود فایل ناموفق بود.";
  } finally {
    fileInput.value = "";
  }
}

function sendSignal(to, signal) {
  socket.emit("voice-signal", { to, signal });
}

function createPeer(peerId) {
  if (peers.has(peerId)) return peers.get(peerId);
  const pc = new RTCPeerConnection(rtcConfig);
  peers.set(peerId, pc);

  if (localStream) {
    localStream.getTracks().forEach(track => pc.addTrack(track, localStream));
  }

  pc.onicecandidate = event => {
    if (event.candidate) sendSignal(peerId, { candidate: event.candidate });
  };

  pc.ontrack = event => {
    let audio = audioElements.get(peerId);
    if (!audio) {
      audio = document.createElement("audio");
      audio.autoplay = true;
      audio.playsInline = true;
      audio.className = "remote-audio";
      document.body.appendChild(audio);
      audioElements.set(peerId, audio);
    }
    audio.srcObject = event.streams[0];
    audio.play().catch(() => {
      voiceStatus.textContent = "برای شنیدن صدا، یک‌بار روی صفحه کلیک کن.";
    });
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      voiceStatus.textContent = "اتصال صوتی برقرار نشد؛ تنظیمات TURN و شبکه را بررسی کن.";
    } else if (pc.connectionState === "connected") {
      voiceStatus.textContent = "اتصال صوتی برقرار شد.";
    }
  };
  return pc;
}

async function startOffer(peerId) {
  const pc = createPeer(peerId);
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    sendSignal(peerId, { description: pc.localDescription });
  } catch (error) {
    console.error("Create offer failed:", error);
  }
}

async function handleSignal(from, signal) {
  const pc = createPeer(from);
  try {
    if (signal.description) {
      await pc.setRemoteDescription(signal.description);
      const queued = pendingCandidates.get(from) || [];
      pendingCandidates.delete(from);
      for (const candidate of queued) await pc.addIceCandidate(candidate);
      if (signal.description.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        sendSignal(from, { description: pc.localDescription });
      }
    } else if (signal.candidate) {
      if (pc.remoteDescription) {
        await pc.addIceCandidate(signal.candidate);
      } else {
        const queued = pendingCandidates.get(from) || [];
        queued.push(signal.candidate);
        pendingCandidates.set(from, queued);
      }
    }
  } catch (error) {
    console.error("WebRTC signaling error:", error);
  }
}

async function joinVoice() {
  if (inVoice) return;
  joinVoiceButton.disabled = true;
  voiceStatus.textContent = "در حال آماده‌سازی ارتباط صوتی...";
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("مرورگر یا آدرس فعلی از میکروفون پشتیبانی نمی‌کند. از localhost یا HTTPS استفاده کن.");
    }

    // Load STUN/TURN configuration before creating any peer connections.
    await loadRtcConfig();

    voiceStatus.textContent = "در حال دریافت اجازه میکروفون...";
    localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

    const result = await new Promise(resolve => socket.emit("voice-join", resolve));
    if (!result?.success) throw new Error(result?.message || "ورود به گفتگوی صوتی انجام نشد.");

    inVoice = true;
    muted = false;
    startSpeakingMeter();
    (result.peers || []).forEach(peerId => startOffer(peerId));

    joinVoiceButton.hidden = true;
    muteButton.disabled = false;
    leaveVoiceButton.disabled = false;
    voiceStatus.textContent = "به گفتگوی صوتی وصل شدی";
    socket.emit("voice-state", { muted });
  } catch (error) {
    if (localStream) localStream.getTracks().forEach(track => track.stop());
    localStream = null;
    joinVoiceButton.disabled = false;
    voiceStatus.textContent = error.message || "دسترسی به میکروفون انجام نشد.";
  }
}

function toggleMute() {
  if (!localStream) return;
  muted = !muted;
  localStream.getAudioTracks().forEach(track => track.enabled = !muted);
  muteButton.textContent = muted ? "🎤 روشن کردن میکروفون" : "🎤 قطع میکروفون";
  voiceStatus.textContent = muted ? "میکروفون بسته است" : "میکروفون فعال است";
  socket.emit("voice-state", { muted });
  if (muted) {
    speakingPeers.delete(socket.id);
    socket.emit("voice-speaking", { speaking: false });
    const ownCard = voiceMembers.querySelector(`[data-peer-id="${CSS.escape(socket.id || "")}"]`);
    if (ownCard) ownCard.classList.remove("speaking");
  }
}

function leaveVoice() {
  if (!inVoice && !localStream) return;
  socket.emit("voice-speaking", { speaking: false });
  socket.emit("voice-leave");
  stopSpeakingMeter();

  for (const [id, pc] of peers) {
    pc.close();
    const audio = audioElements.get(id);
    if (audio) audio.remove();
  }
  peers.clear();
  audioElements.clear();
  pendingCandidates.clear();

  if (localStream) localStream.getTracks().forEach(track => track.stop());
  localStream = null;
  inVoice = false;
  muted = false;
  joinVoiceButton.hidden = false;
  joinVoiceButton.disabled = false;
  muteButton.disabled = true;
  leaveVoiceButton.disabled = true;
  muteButton.textContent = "🎤 قطع میکروفون";
  voiceStatus.textContent = "از گفتگوی صوتی خارج شدی";
  renderVoiceMembers([]);
}

async function startRoom() {
  if (roomStarted) return;
  if (!code) { location.href = "/"; return; }
  try {
    const me = await fetch("/api/me", { credentials: "same-origin" }).then(r => r.json());
    if (!me.user) { location.href = "/auth.html"; return; }
    myUsername = me.user.username;
    document.getElementById("roomCode").textContent = code;

    const check = await new Promise(resolve => socket.emit("check-room", { code }, resolve));
    if (!check?.success) {
      alert(check?.message || "روم پیدا نشد.");
      location.href = "/";
      return;
    }

    document.getElementById("roomTitle").textContent = check.name;
    socket.emit("join-room", { code }, response => {
      if (!response?.success) {
        alert(response?.message || "ورود به روم انجام نشد.");
        location.href = "/";
        return;
      }
      roomStarted = true;
      renderMembers(response.room.members);
      (response.history || []).forEach(addMessage);
      fetch(`/api/rooms/${encodeURIComponent(code)}/files`, { credentials: "same-origin" })
        .then(r => r.json())
        .then(data => (data.files || []).reverse().forEach(renderFile))
        .catch(() => {});
      document.getElementById("connectionState").textContent = "متصل به روم";
    });
  } catch {
    document.getElementById("connectionState").textContent = "خطا در اتصال";
  }
}

socket.on("connect", startRoom);
socket.on("connect_error", () => {
  document.getElementById("connectionState").textContent = "اتصال برقرار نشد";
});
socket.on("room-updated", room => renderMembers(room.members));
socket.on("new-message", addMessage);
socket.on("new-file", renderFile);
socket.on("voice-speaking", data => {
  if (!data?.id) return;
  if (data.speaking) speakingPeers.add(data.id);
  else speakingPeers.delete(data.id);
  const card = voiceMembers.querySelector(`[data-peer-id="${CSS.escape(data.id)}"]`);
  if (card) card.classList.toggle("speaking", Boolean(data.speaking));
});
socket.on("voice-peer-joined", () => {
  // The participant who just joined starts the offer to existing voice participants.
});
socket.on("voice-signal", data => handleSignal(data.from, data.signal));
socket.on("voice-peer-left", data => {
  const pc = peers.get(data.id);
  if (pc) pc.close();
  peers.delete(data.id);
  pendingCandidates.delete(data.id);
  const audio = audioElements.get(data.id);
  if (audio) audio.remove();
  audioElements.delete(data.id);
});
socket.on("voice-members", renderVoiceMembers);

joinVoiceButton.addEventListener("click", joinVoice);
muteButton.addEventListener("click", toggleMute);
leaveVoiceButton.addEventListener("click", leaveVoice);
fileInput.addEventListener("change", () => uploadSelectedFile(fileInput.files?.[0]));

document.getElementById("messageForm").addEventListener("submit", event => {
  event.preventDefault();
  const input = document.getElementById("messageInput");
  const message = input.value.trim();
  if (!message) return;
  socket.emit("send-message", { message });
  input.value = "";
  input.focus();
});

document.getElementById("leaveButton").addEventListener("click", () => {
  leaveVoice();
  socket.emit("leave-room");
  location.href = "/";
});

window.addEventListener("beforeunload", () => {
  stopSpeakingMeter();
  if (localStream) localStream.getTracks().forEach(track => track.stop());
});
