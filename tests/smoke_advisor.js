"use strict";

// Copre il consigliere AI (Groq): il rifiuto quando non e' configurato,
// quando l'asta non e' in pausa, quando chi chiede e' uno spettatore, e
// che una chiamata VERA con una chiave finta fallisca in modo pulito
// (nessun crash del server, un errore chiaro all'utente) - non testa una
// risposta vera di Groq perche' non abbiamo una chiave API reale da usare
// in un test automatico: quella parte va provata a mano con una chiave
// vera prima di usarla con gli amici (vedi README).

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4003;
const URL = `http://localhost:${PORT}`;

function log(msg) { console.log(`[advisor] ${msg}`); }
function fail(msg) { console.error(`[advisor] FAIL: ${msg}`); process.exitCode = 1; }
function assert(cond, msg) { if (!cond) fail(msg); else log(`ok - ${msg}`); }
function wait(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function emitAck(socket, event, payload) { return new Promise((resolve) => socket.emit(event, payload, resolve)); }

function waitForState(socket, predicate, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for state (${predicate})`)), timeoutMs);
    function handler(state) {
      if (predicate(state)) {
        socket.off("lobby:state", handler);
        clearTimeout(timer);
        resolve(state);
      }
    }
    socket.on("lobby:state", handler);
  });
}

async function main() {
  const server = spawn(process.execPath, [path.join(__dirname, "..", "server.js")], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: "pipe",
  });
  server.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
  server.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));
  await wait(800);

  try {
    const host = io(URL, { transports: ["websocket"] });
    const guest = io(URL, { transports: ["websocket"] });
    const spectator = io(URL, { transports: ["websocket"] });
    await Promise.all([host, guest, spectator].map((s) => new Promise((r) => s.on("connect", r))));

    const createRes = await emitAck(host, "lobby:create", { hostName: "Host" });
    const code = createRes.state.code;
    await emitAck(guest, "lobby:join", { code, name: "Ospite" });
    await emitAck(spectator, "lobby:join", { code, name: "Spettatore", isSpectator: true });

    const askBeforeConfig = await emitAck(guest, "advisor:ask", { question: "chi prendo?" });
    assert(!askBeforeConfig.ok, "consigliere rifiuta: nessuna chiave impostata ancora");

    const setKeyNoAuth = await emitAck(host, "lobby:setAdvisorKey", { apiKey: "chiave-finta-123" });
    assert(!setKeyNoAuth.ok, "impostare la chiave senza aver sbloccato le impostazioni viene rifiutato");

    await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "zenofanta" });
    const setKeyRes = await emitAck(host, "lobby:setAdvisorKey", { apiKey: "chiave-finta-123" });
    assert(setKeyRes.ok, "host imposta la chiave del consigliere dopo essersi autenticato");

    const stateAfterKey = await waitForState(guest, (s) => s.hasAdvisorKey === true);
    assert(stateAfterKey.hasAdvisorKey, "gli altri partecipanti vedono che il consigliere e' configurato (mai la chiave stessa)");
    assert(JSON.stringify(stateAfterKey).indexOf("chiave-finta-123") === -1, "la chiave vera non compare MAI nello stato mandato ai client");

    const askNotPaused = await emitAck(guest, "advisor:ask", { question: "chi prendo?" });
    assert(!askNotPaused.ok, "consigliere rifiuta: l'asta non e' nemmeno iniziata/in pausa");

    await emitAck(host, "lobby:updateSettings", { budget: 100, nominationSeconds: 10, minIncrement: 1 });
    const startedPromise = waitForState(guest, (s) => s.status === "auction" && s.current);
    await emitAck(host, "lobby:start", {});
    await startedPromise;

    const askDuringLiveAuction = await emitAck(guest, "advisor:ask", { question: "chi prendo?" });
    assert(!askDuringLiveAuction.ok, "consigliere rifiuta: l'asta e' in corso, non in pausa");

    await emitAck(host, "auction:pause", {});
    await waitForState(guest, (s) => s.paused === true);

    const askAsSpectator = await emitAck(spectator, "advisor:ask", { question: "chi prendo?" });
    assert(!askAsSpectator.ok, "consigliere rifiuta: chi chiede e' uno spettatore");

    const askEmpty = await emitAck(guest, "advisor:ask", { question: "   " });
    assert(!askEmpty.ok, "consigliere rifiuta una domanda vuota");

    // Chiave finta -> Groq risponde con un errore vero (o la richiesta
    // fallisce di rete): deve tornare un errore pulito all'utente, MAI
    // far cadere il server e MAI far restare l'utente senza risposta.
    const askRealCall = await emitAck(guest, "advisor:ask", { question: "Ho bisogno di un difensore economico, chi mi consigli?" });
    assert(!askRealCall.ok, "con una chiave finta, la chiamata vera a Groq fallisce in modo pulito (atteso, nessuna chiave reale nel test)");
    assert(typeof askRealCall.error === "string" && askRealCall.error.length > 0, "arriva un messaggio di errore leggibile, non un crash silenzioso");

    const stillAlive = await emitAck(host, "auction:resume", {});
    assert(stillAlive.ok, "il server e' ancora vivo e risponde dopo l'errore della chiamata AI (nessun crash)");

    log("TUTTO OK");
  } catch (e) {
    fail(e.stack || String(e));
  } finally {
    server.kill();
    await wait(200);
    process.exit(process.exitCode || 0);
  }
}

main();
