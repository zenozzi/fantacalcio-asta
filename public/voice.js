"use strict";

// Chat vocale in tempo reale tra tutti quelli nella lobby, per tutta la
// durata (lobby + asta), a maglia diretta (ognuno si connette a tutti gli
// altri): il server (vedi server.js, eventi voice:*) fa SOLO da
// centralino per la segnalazione WebRTC (chi c'e', passare offerte/
// risposte/candidati ICE tra due pid) - l'audio vero non passa MAI dal
// server, va diretto da browser a browser una volta stabilita la
// connessione.
//
// Limiti onesti (nessuna infrastruttura in piu' da pagare/gestire):
// - serve HTTPS (o localhost): il sito di Render gia' lo e', ma provarla
//   da un altro telefono sulla stessa WiFi via http://<ip-locale>:3000
//   NON funzionera' per il microfono (i browser lo vietano fuori da un
//   "contesto sicuro"), anche se il resto dell'app si' .
// - nessun server TURN di riserva: su reti molto restrittive (alcune
//   aziendali/hotel) la connessione diretta tra due browser puo' non
//   riuscire a stabilirsi. Capita raramente per uso normale in casa/con
//   dati mobili.
// - una maglia diretta (ognuno-con-ognuno) scala bene per audio fino a
//   una decina abbondante di persone; oltre diventerebbe pesante (server
//   di inoltro vero, fuori scope per ora).

const ICE_SERVERS = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };
const SPEAKING_THRESHOLD = 12; // livello medio sopra il quale si considera "sta parlando"

let localStream = null;
let voiceActive = false;
let muted = false;
let voiceAudioCtx = null;
let speakingTickHandle = null;
let lastRoster = [];
let lastMyPid = null;

const peers = new Map(); // pid -> RTCPeerConnection
const peerStatus = new Map(); // pid -> "connecting" | "connected" | "failed"
const audioEls = new Map(); // pid -> <audio>
const pendingCandidates = new Map(); // pid -> [candidati arrivati prima del remoteDescription]
const analysers = new Map(); // pid ("me" per il proprio microfono) -> { analyser, data }

function ensureAudioCtx() {
  if (!voiceAudioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    voiceAudioCtx = new Ctx();
  }
  if (voiceAudioCtx.state === "suspended") voiceAudioCtx.resume();
  return voiceAudioCtx;
}

function setupSpeakingDetection(key, stream) {
  try {
    const ctx = ensureAudioCtx();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    source.connect(analyser);
    analysers.set(key, { analyser, data: new Uint8Array(analyser.frequencyBinCount) });
  } catch (e) {
    console.warn("[voice] analisi del volume non disponibile:", e);
  }
}

function tickSpeaking() {
  for (const [key, { analyser, data }] of analysers) {
    analyser.getByteFrequencyData(data);
    const avg = data.reduce((a, b) => a + b, 0) / data.length;
    const speaking = !muted && avg > SPEAKING_THRESHOLD;
    const li = document.querySelector(`#voiceRosterList li[data-pid="${key}"]`);
    if (li) li.classList.toggle("speaking", speaking && (key !== "me" || !muted));
  }
  speakingTickHandle = requestAnimationFrame(tickSpeaking);
}

async function createPeerConnection(otherPid) {
  const pc = new RTCPeerConnection(ICE_SERVERS);
  if (localStream) {
    localStream.getTracks().forEach((track) => pc.addTrack(track, localStream));
  }
  pc.onicecandidate = (e) => {
    if (e.candidate) socket.emit("voice:signal", { to: otherPid, data: { type: "ice", candidate: e.candidate } });
  };
  pc.ontrack = (e) => {
    attachRemoteAudio(otherPid, e.streams[0]);
    setupSpeakingDetection(otherPid, e.streams[0]);
  };
  pc.onconnectionstatechange = () => {
    peerStatus.set(otherPid, pc.connectionState);
    renderRoster();
    // Se una connessione si rompe DAVVERO (non solo un blip momentaneo),
    // la si toglie: se l'altro e' ancora nel roster, sync() la ricreera'
    // al prossimo aggiornamento di stato.
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      closePeer(otherPid);
      renderRoster();
    }
  };
  peers.set(otherPid, pc);
  peerStatus.set(otherPid, "connecting");
  return pc;
}

async function flushPendingCandidates(pid, pc) {
  const queued = pendingCandidates.get(pid);
  if (!queued) return;
  for (const candidate of queued) {
    try {
      await pc.addIceCandidate(candidate);
    } catch (e) {
      console.warn("[voice] candidato ICE scartato:", e);
    }
  }
  pendingCandidates.delete(pid);
}

async function createOffer(otherPid) {
  const pc = await createPeerConnection(otherPid);
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  socket.emit("voice:signal", { to: otherPid, data: { type: "offer", sdp: offer } });
}

function attachRemoteAudio(pid, stream) {
  let el = audioEls.get(pid);
  if (!el) {
    el = document.createElement("audio");
    el.autoplay = true;
    el.dataset.voicePid = pid;
    document.body.appendChild(el);
    audioEls.set(pid, el);
  }
  el.srcObject = stream;
}

function closePeer(pid) {
  const pc = peers.get(pid);
  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.close();
  }
  peers.delete(pid);
  peerStatus.delete(pid);
  pendingCandidates.delete(pid);
  analysers.delete(pid);
  const el = audioEls.get(pid);
  if (el) {
    el.srcObject = null;
    el.remove();
    audioEls.delete(pid);
  }
}

function closeAllPeers() {
  for (const pid of [...peers.keys()]) closePeer(pid);
}

socket.on("voice:signal", async ({ from, data } = {}) => {
  if (!voiceActive || !from || !data) return;
  try {
    if (data.type === "offer") {
      let pc = peers.get(from);
      if (!pc) pc = await createPeerConnection(from);
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      await flushPendingCandidates(from, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      socket.emit("voice:signal", { to: from, data: { type: "answer", sdp: answer } });
    } else if (data.type === "answer") {
      const pc = peers.get(from);
      if (pc) {
        await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
        await flushPendingCandidates(from, pc);
      }
    } else if (data.type === "ice") {
      const pc = peers.get(from);
      if (pc && pc.remoteDescription) {
        try {
          await pc.addIceCandidate(data.candidate);
        } catch (e) {
          console.warn("[voice] candidato ICE scartato:", e);
        }
      } else {
        if (!pendingCandidates.has(from)) pendingCandidates.set(from, []);
        pendingCandidates.get(from).push(data.candidate);
      }
    }
  } catch (e) {
    console.error("[voice] errore nella negoziazione WebRTC:", e);
  }
});

function renderRoster() {
  const list = document.getElementById("voiceRosterList");
  if (!list) return;
  list.innerHTML = lastRoster
    .map((p) => {
      const isMe = p.pid === lastMyPid;
      const status = isMe ? "connected" : peerStatus.get(p.pid) || "connecting";
      return `<li data-pid="${isMe ? "me" : p.pid}" class="${status === "connecting" ? "connecting" : ""}">
        <span class="vr-dot"></span>
        <span class="vr-name">${escapeHtml(p.name)}</span>
        ${isMe ? `<span class="vr-you">${t("you")}</span>` : ""}
      </li>`;
    })
    .join("");
}

// Chiamata ad ogni aggiornamento di stato della lobby (vedi app.js
// onState): confronta chi e' ADESSO nel roster vocale con chi ho gia' una
// connessione aperta, apre quelle nuove mancanti e chiude quelle per chi
// se n'e' andato. Chi inizia la connessione tra due persone e' deciso in
// modo deterministico dal confronto dei pid (il "minore" apre l'offerta):
// cosi' non serve nessuna negoziazione su chi debba iniziare, ed entrambi
// i lati arrivano alla stessa conclusione senza rischio di doppie
// connessioni o di nessuno che inizia.
function sync(roster, myPid) {
  lastRoster = roster || [];
  lastMyPid = myPid;
  if (!voiceActive) return;

  const rosterPids = new Set(lastRoster.map((p) => p.pid).filter((pid) => pid !== myPid));

  for (const pid of [...peers.keys()]) {
    if (!rosterPids.has(pid)) closePeer(pid);
  }
  for (const pid of rosterPids) {
    if (peers.has(pid)) continue;
    if (myPid < pid) createOffer(pid);
    // se myPid > pid, aspetto la SUA offerta (voice:signal in arrivo la creera')
  }
  renderRoster();
}

// Nessuna promessa qui dentro deve poter restare in sospeso per sempre:
// sia getUserMedia che l'ack del server sono round-trip verso qualcos'altro
// (l'utente che deve rispondere a un permesso, la rete) che in teoria non
// garantiscono MAI di rispondere - senza un limite di tempo, il bottone
// "Connessione..." poteva restare disabilitato per sempre con l'utente
// senza nessun messaggio d'errore e nessun modo di riprovare (bug reale
// riscontrato: funzionava da telefono, si bloccava cosi' da PC).
function withTimeout(promise, ms, timeoutMessage) {
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => setTimeout(() => reject(new Error(timeoutMessage)), ms)),
  ]);
}

async function enable() {
  if (voiceActive) return { ok: true };
  try {
    localStream = await withTimeout(
      navigator.mediaDevices.getUserMedia({ audio: true, video: false }),
      20000,
      "mic-timeout"
    );
  } catch (e) {
    return { ok: false, error: e?.message === "mic-timeout" ? t("voiceMicTimeout") : micErrorMessage(e) };
  }
  setupSpeakingDetection("me", localStream);
  voiceActive = true;
  muted = false;
  if (!speakingTickHandle) tickSpeaking();

  const joinPromise = new Promise((resolve) => {
    socket.emit("voice:join", {}, (res) => {
      resolve(res?.ok ? { ok: true } : { ok: false, error: res?.error || t("errGeneric") });
    });
  });

  let result;
  try {
    result = await withTimeout(joinPromise, 10000, "join-timeout");
  } catch (e) {
    result = { ok: false, error: t("voiceJoinTimeout") };
  }
  if (!result.ok) disable();
  return result;
}

function disable() {
  if (!voiceActive) return;
  voiceActive = false;
  closeAllPeers();
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  analysers.delete("me");
  if (speakingTickHandle) {
    cancelAnimationFrame(speakingTickHandle);
    speakingTickHandle = null;
  }
  socket.emit("voice:leave", {});
}

function toggleMute() {
  if (!localStream) return muted;
  muted = !muted;
  localStream.getAudioTracks().forEach((t) => (t.enabled = !muted));
  return muted;
}

function micErrorMessage(e) {
  if (e && (e.name === "NotAllowedError" || e.name === "PermissionDeniedError")) return t("voiceMicDenied");
  if (e && e.name === "NotFoundError") return t("voiceMicMissing");
  return t("voiceMicError");
}

window.Voice = {
  enable,
  disable,
  toggleMute,
  sync,
  isActive: () => voiceActive,
  isMuted: () => muted,
};
