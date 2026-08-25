"use strict";

// Copre la parte di SEGNALAZIONE della chat vocale (voice:join/leave/
// signal): il vero audio WebRTC non e' testabile qui (serve un browser
// vero, getUserMedia, microfoni reali), ma la logica del server - chi
// risulta "in chiamata", l'inoltro dei messaggi di negoziazione al pid
// giusto, l'isolamento tra lobby diverse, la pulizia alla disconnessione
// - e' codice server vero con rischio vero di bug, quindi va testata
// come tutto il resto.

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4005;
const URL = `http://localhost:${PORT}`;

function log(msg) { console.log(`[voice] ${msg}`); }
function fail(msg) { console.error(`[voice] FAIL: ${msg}`); process.exitCode = 1; }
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
    const outsider = io(URL, { transports: ["websocket"] }); // in una lobby DIVERSA
    await Promise.all([host, guest, outsider].map((s) => new Promise((r) => s.on("connect", r))));

    const createRes = await emitAck(host, "lobby:create", { hostName: "Host" });
    const code = createRes.state.code;
    const hostPid = createRes.state.you.pid;
    const joinRes = await emitAck(guest, "lobby:join", { code, name: "Ospite" });
    const guestPid = joinRes.state.you.pid;

    const otherLobby = await emitAck(outsider, "lobby:create", { hostName: "Estraneo" });
    const outsiderPid = otherLobby.state.you.pid;

    assert(createRes.state.voiceRoster.length === 0, "nessuno in chiamata all'inizio");

    // --- entrare in chiamata aggiorna il roster per tutti nella lobby ---
    const rosterAfterHostJoin = waitForState(guest, (s) => s.voiceRoster.length === 1);
    const voiceJoinRes = await emitAck(host, "voice:join", {});
    assert(voiceJoinRes.ok, "l'host entra in chat vocale");
    const stateAfterHostJoin = await rosterAfterHostJoin;
    assert(stateAfterHostJoin.voiceRoster[0].pid === hostPid && stateAfterHostJoin.voiceRoster[0].name === "Host", "il roster mostra pid e nome corretti");

    const rosterAfterGuestJoin = waitForState(host, (s) => s.voiceRoster.length === 2);
    await emitAck(guest, "voice:join", {});
    const stateAfterGuestJoin = await rosterAfterGuestJoin;
    assert(stateAfterGuestJoin.voiceRoster.some((p) => p.pid === guestPid), "il roster ora include anche l'ospite");

    // --- inoltro dei messaggi di segnalazione (offerte/risposte/ICE finte, il contenuto non conta qui) ---
    const signalPromise = new Promise((resolve) => guest.once("voice:signal", resolve));
    host.emit("voice:signal", { to: guestPid, data: { type: "offer", sdp: "FAKE_SDP_PER_IL_TEST" } });
    const received = await signalPromise;
    assert(received.from === hostPid, "il segnale arriva con il pid VERO del mittente (non falsificabile dal client)");
    assert(received.data.type === "offer" && received.data.sdp === "FAKE_SDP_PER_IL_TEST", "il contenuto del segnale arriva intatto, il server non lo tocca/interpreta");

    // --- isolamento tra lobby: un pid di un'ALTRA lobby non deve ricevere nulla ---
    let leakedToOutsider = false;
    outsider.once("voice:signal", () => { leakedToOutsider = true; });
    host.emit("voice:signal", { to: outsiderPid, data: { type: "offer", sdp: "non-dovrebbe-arrivare" } });
    await wait(500);
    assert(!leakedToOutsider, "un segnale verso un pid di un'altra lobby non viene consegnato");

    // --- uscire dalla chat vocale aggiorna il roster ---
    const rosterAfterLeave = waitForState(host, (s) => s.voiceRoster.length === 1);
    await emitAck(guest, "voice:leave", {});
    const stateAfterLeave = await rosterAfterLeave;
    assert(!stateAfterLeave.voiceRoster.some((p) => p.pid === guestPid), "l'ospite non risulta piu' in chat vocale dopo voice:leave");

    // --- la disconnessione pulisce il roster da sola (il socket non c'e' piu') ---
    await emitAck(guest, "voice:join", {});
    const rosterAfterDisconnect = waitForState(host, (s) => s.voiceRoster.length === 1 && s.participants.find((p) => p.name === "Ospite")?.connected === false);
    guest.disconnect();
    const stateAfterDisconnect = await rosterAfterDisconnect;
    assert(!stateAfterDisconnect.voiceRoster.some((p) => p.pid === guestPid), "chi si disconnette esce automaticamente dal roster vocale");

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
