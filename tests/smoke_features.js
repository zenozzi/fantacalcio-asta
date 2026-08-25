"use strict";

// Copre le funzionalita' aggiunte dopo la prima versione: rispetto dei
// ruoli in rosa, spettatori, pausa/ripresa (compreso che la pausa
// congeli DAVVERO un conto alla rovescia gia' partito, non solo che
// blocchi nuove offerte), "salta, nessuno offre" (necessario ora che il
// tempo per aprire le offerte e' illimitato: senza, un giocatore su cui
// nessuno puo'/vuole offrire bloccherebbe l'asta per sempre), e annulla
// ultima vendita. Usa un mini-listone importato via CSV (2 soli
// giocatori, stesso ruolo) apposta per rendere il test deterministico e
// veloce da seguire, invece di dipendere dall'ordine del listone
// integrato da 210 giocatori.

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4001;
const URL = `http://localhost:${PORT}`;

function log(msg) { console.log(`[features] ${msg}`); }
function fail(msg) { console.error(`[features] FAIL: ${msg}`); process.exitCode = 1; }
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
    const specJoin = await emitAck(spectator, "lobby:join", { code, name: "Spettatore", isSpectator: true });
    assert(specJoin.ok && specJoin.state.you.isSpectator, "lo spettatore entra segnato come spettatore");

    const importBeforeAuth = await emitAck(host, "lobby:importPlayers", { csvText: "PlayerX,TeamX,A,10" });
    assert(!importBeforeAuth.ok, "import rifiutato prima di sbloccare le impostazioni");
    const authRes = await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "zenofanta" });
    assert(authRes.ok, "host sblocca le impostazioni con le credenziali di default");

    const importRes = await emitAck(host, "lobby:importPlayers", {
      csvText: "nome,squadra,ruolo,quotazione\nPlayerOne,TeamA,A,10\nPlayerTwo,TeamB,A,10",
    });
    assert(importRes.ok && importRes.count === 2, "import CSV di 2 giocatori riuscito");

    const settingsRes = await emitAck(host, "lobby:updateSettings", {
      budget: 100,
      rebidSeconds: 3,
      minIncrement: 1,
      order: "random",
      enforceRoster: true,
      squadSlots: { P: 0, D: 0, C: 0, A: 1 },
    });
    assert(settingsRes.ok, "impostazioni con rispetto dei ruoli salvate");

    const startedPromise = waitForState(guest, (s) => s.status === "auction" && s.current);
    await emitAck(host, "lobby:start", {});
    const auctionState = await startedPromise;
    assert(auctionState.current.player.name === "PlayerOne" || auctionState.current.player.name === "PlayerTwo", "primo dei 2 giocatori importati e' in asta");
    assert(auctionState.current.deadline === null, "tempo illimitato finche' nessuno offre");

    const specBid = await emitAck(spectator, "auction:bid", { amount: 5 });
    assert(!specBid.ok, "uno spettatore non puo' offrire");

    const firstPlayerName = auctionState.current.player.name;
    const bid1 = await emitAck(guest, "auction:bid", { amount: 5 });
    assert(bid1.ok, "l'ospite offre sul primo giocatore, il conto alla rovescia parte");

    // --- la pausa deve congelare DAVVERO un conto alla rovescia gia' in corso ---
    const pauseRes = await emitAck(host, "auction:pause", {});
    assert(pauseRes.ok, "l'host mette in pausa subito dopo l'offerta");
    const pausedState = await waitForState(guest, (s) => s.paused === true);
    assert(pausedState.paused, "tutti vedono l'asta in pausa");

    await wait(4000); // rebidSeconds=3: se la pausa non congelasse davvero il conto, a questo punto sarebbe gia' risolto
    const stillPausedOnFirst = await emitAck(host, "auction:pause", {}); // in pausa gia' -> deve fallire
    assert(!stillPausedOnFirst.ok, "l'asta e' rimasta in pausa");
    const guestSnapshotDuringPause = pausedState.participants.find((p) => p.name === "Ospite");
    assert(guestSnapshotDuringPause.remainingBudget === 100, "il budget dell'ospite NON e' ancora stato scalato: il primo giocatore non si e' risolto da solo durante la pausa");

    const resultPromise1 = new Promise((resolve) => guest.once("auction:result", resolve));
    const resumeRes = await emitAck(host, "auction:resume", {});
    assert(resumeRes.ok, "l'host riprende l'asta");
    const result1 = await resultPromise1;
    assert(result1.sold && result1.player.name === firstPlayerName, `primo giocatore (${firstPlayerName}) venduto dopo la ripresa`);

    const secondNomination = await waitForState(host, (s) => s.current && s.current.player.name !== firstPlayerName, 8000);
    const secondPlayerName = secondNomination.current.player.name;
    assert(secondPlayerName !== firstPlayerName, `secondo giocatore in asta: ${secondPlayerName}`);
    assert(secondNomination.current.deadline === null, "tempo illimitato anche per il secondo giocatore");

    const rosterFullBid = await emitAck(guest, "auction:bid", { amount: 5 });
    assert(!rosterFullBid.ok, "offerta rifiutata: ruolo A gia' pieno (rispetto ruoli attivo)");

    // --- nessuno PUO' offrire sul secondo giocatore (ruolo pieno per l'unico
    // bidder reale): senza "salta", l'asta resterebbe bloccata per sempre ---
    const skipByGuest = await emitAck(guest, "auction:skip", {});
    assert(!skipByGuest.ok, "solo l'host puo' forzare il passaggio, non un partecipante qualsiasi");

    const resultPromise2 = new Promise((resolve) => guest.once("auction:result", resolve));
    const skipRes = await emitAck(host, "auction:skip", {});
    assert(skipRes.ok, "l'host forza il passaggio al giocatore successivo");
    const result2 = await resultPromise2;
    assert(result2.sold === false && result2.player.name === secondPlayerName, `secondo giocatore (${secondPlayerName}) invenduto dopo lo skip`);

    const finishedState = await waitForState(host, (s) => s.status === "finished", 8000);
    assert(finishedState.status === "finished", "asta conclusa (2 giocatori importati, entrambi processati)");

    // --- annulla ultima vendita, dopo la fine dell'asta ---
    const undoResultPromise = waitForState(guest, (s) => s.status === "auction" && s.current?.player.name === secondPlayerName, 8000);
    const undoRes = await emitAck(host, "auction:undo", {});
    assert(undoRes.ok, "l'host annulla l'ultima voce (il secondo giocatore, invenduto)");
    const afterUndo = await undoResultPromise;
    assert(afterUndo.status === "auction", "l'asta torna in corso dopo l'annullamento (era finita)");
    assert(afterUndo.current.player.name === secondPlayerName, "il giocatore annullato e' di nuovo in asta");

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
