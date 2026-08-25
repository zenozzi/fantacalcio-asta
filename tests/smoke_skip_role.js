"use strict";

// Verifica specifica per l'auto-skip: quando OGNI partecipante non-spettatore
// (host compreso: se anche l'host non ha ancora completato un ruolo, quel
// ruolo NON e' ancora "pieno per tutti" e non va saltato) ha gia' riempito
// un ruolo, i giocatori di quel ruolo ancora in coda vengono saltati in
// automatico invece di essere messi comunque all'asta senza che nessuno
// possa offrire.

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4002;
const URL = `http://localhost:${PORT}`;

function log(msg) { console.log(`[skip] ${msg}`); }
function fail(msg) { console.error(`[skip] FAIL: ${msg}`); process.exitCode = 1; }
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
    await Promise.all([host, guest].map((s) => new Promise((r) => s.on("connect", r))));

    const createRes = await emitAck(host, "lobby:create", { hostName: "Host" });
    const code = createRes.state.code;
    await emitAck(guest, "lobby:join", { code, name: "Ospite" });
    await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "zenofanta" });

    // 3 giocatori, tutti ruolo A: con squadSlots.A=1 e 2 partecipanti,
    // dopo che ENTRAMBI ne hanno comprato uno il terzo deve saltare da solo.
    await emitAck(host, "lobby:importPlayers", {
      csvText: "PlayerA1,T,A,10\nPlayerA2,T,A,10\nPlayerA3,T,A,10",
    });
    await emitAck(host, "lobby:updateSettings", {
      budget: 100, nominationSeconds: 10, minIncrement: 1, order: "random",
      enforceRoster: true, squadSlots: { P: 0, D: 0, C: 0, A: 1 },
    });

    const startedPromise = waitForState(guest, (s) => s.status === "auction" && s.current);
    await emitAck(host, "lobby:start", {});
    await startedPromise;

    // Il guest si aggiudica il primo giocatore.
    const result1Promise = new Promise((resolve) => guest.once("auction:result", resolve));
    await emitAck(guest, "auction:bid", { amount: 5 });
    const result1 = await result1Promise;
    assert(result1.sold && result1.buyerName === "Ospite", `${result1.player.name} venduto all'ospite`);

    const secondNomination = await waitForState(host, (s) => s.current && s.current.player.name !== result1.player.name, 8000);
    assert(secondNomination.status === "auction", "l'asta continua: il ruolo A NON e' ancora pieno per l'host");

    // Ora tocca all'host aggiudicarsi il secondo: DOPO questo, sia host che
    // ospite avranno 1/1 nel ruolo A, quindi il terzo giocatore deve saltare.
    const result2Promise = new Promise((resolve) => host.once("auction:result", resolve));
    await emitAck(host, "auction:bid", { amount: 5 });
    const result2 = await result2Promise;
    assert(result2.sold && result2.buyerName === "Host", `${result2.player.name} venduto all'host`);

    // A questo punto la coda ha ancora 1 giocatore (il terzo), ma il ruolo A
    // e' pieno per TUTTI: deve saltare da solo e l'asta finire subito,
    // SENZA mai diventare "current" (nessuno potrebbe comunque offrirci).
    const finishedState = await waitForState(guest, (s) => s.status === "finished", 8000);
    const skippedEntry = finishedState.soldLog.find((e) => e.skipped);
    assert(!!skippedEntry, "il terzo giocatore risulta 'skipped' nello storico");
    assert(skippedEntry && !skippedEntry.sold, "l'entry saltata non e' segnata come venduta");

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
