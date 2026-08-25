"use strict";

// Effetti sonori generati al volo con la Web Audio API: niente file audio
// da scaricare/servire, funziona anche offline in locale. I browser
// bloccano l'audio finche' l'utente non ha interagito almeno una volta con
// la pagina (clic, tocco): l'AudioContext viene creato/ripreso al primo
// clic su un bottone qualsiasi, che nel flusso normale dell'app succede
// sempre prima che serva un suono vero (crea/entra nella lobby).
let audioCtx = null;

function ensureAudio() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    audioCtx = new Ctx();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

document.addEventListener("click", () => ensureAudio(), { once: true, capture: true });

function tone(freq, startTime, duration, type, gainPeak) {
  const ctx = ensureAudio();
  if (!ctx) return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type || "sine";
  osc.frequency.setValueAtTime(freq, startTime);
  gain.gain.setValueAtTime(0, startTime);
  gain.gain.linearRampToValueAtTime(gainPeak ?? 0.2, startTime + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);
  osc.connect(gain).connect(ctx.destination);
  osc.start(startTime);
  osc.stop(startTime + duration);
}

const Sounds = {
  bid() {
    const ctx = ensureAudio();
    if (!ctx) return;
    tone(520, ctx.currentTime, 0.09, "triangle", 0.15);
  },
  tick() {
    const ctx = ensureAudio();
    if (!ctx) return;
    tone(880, ctx.currentTime, 0.06, "square", 0.08);
  },
  sold() {
    const ctx = ensureAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    tone(523, t, 0.14, "sine", 0.2);
    tone(659, t + 0.1, 0.14, "sine", 0.2);
    tone(784, t + 0.2, 0.22, "sine", 0.22);
  },
  unsold() {
    const ctx = ensureAudio();
    if (!ctx) return;
    const t = ctx.currentTime;
    tone(300, t, 0.18, "sine", 0.15);
    tone(220, t + 0.14, 0.24, "sine", 0.15);
  },
};
