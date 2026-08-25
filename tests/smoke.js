"use strict";

// Test end-to-end manuale (non un framework di test vero, solo per
// verificare prima della consegna che il ciclo reale dell'asta funzioni):
// crea un server vero su una porta di test, simula due partecipanti con
// socket.io-client, e controlla che offerte/timer/vendita/riconnessione
// si comportino come devono. Va lanciato a mano (`node tests/smoke.js`),
// non fa parte dell'avvio normale dell'app.

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 3999;
const URL = `http://localhost:${PORT}`;

function log(msg) {
  console.log(`[smoke] ${msg}`);
}
function fail(msg) {
  console.error(`[smoke] FAIL: ${msg}`);
  process.exitCode = 1;
}
function assert(cond, msg) {
  if (!cond) fail(msg);
  else log(`ok - ${msg}`);
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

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

  await wait(800); // tempo per far partire il server prima di connettersi

  try {
    const host = io(URL, { transports: ["websocket"] });
    const guest = io(URL, { transports: ["websocket"] });
    await Promise.all([
      new Promise((r) => host.on("connect", r)),
      new Promise((r) => guest.on("connect", r)),
    ]);
    log("entrambi i socket connessi");

    const createRes = await emitAck(host, "lobby:create", { hostName: "Host" });
    assert(createRes.ok, "creazione lobby riuscita");
    const code = createRes.state.code;
    assert(/^[A-Z2-9]{5}$/.test(code), `codice lobby ben formato (${code})`);

    const joinRes = await emitAck(guest, "lobby:join", { code, name: "Ospite" });
    assert(joinRes.ok, "ospite entrato nella lobby");

    const wrongAuth = await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "sbagliata" });
    assert(!wrongAuth.ok, "password sbagliata rifiutata");
    const authRes = await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "zenofanta" });
    assert(authRes.ok, "host sblocca le impostazioni con le credenziali giuste");

    const settingsBeforeAuth = await emitAck(guest, "lobby:updateSettings", { budget: 999 });
    assert(!settingsBeforeAuth.ok, "senza aver sbloccato le impostazioni, il salvataggio viene rifiutato");

    const settingsRes = await emitAck(host, "lobby:updateSettings", {
      leagues: ["Serie A"],
      budget: 100,
      rebidSeconds: 5,
      minIncrement: 1,
      order: "expensive_first",
      language: "it",
    });
    assert(settingsRes.ok, "impostazioni salvate dall'host");

    const guestRejectedSettings = await emitAck(guest, "lobby:updateSettings", { budget: 999 });
    assert(!guestRejectedSettings.ok, "un non-host non puo' cambiare le impostazioni");

    const startPromise = waitForState(guest, (s) => s.status === "auction" && s.current);
    const startRes = await emitAck(host, "lobby:start", {});
    assert(startRes.ok, "asta avviata dall'host");
    const auctionState = await startPromise;
    assert(auctionState.current.player.name, `primo giocatore in asta: ${auctionState.current.player.name}`);
    assert(auctionState.current.highestBid === 0, "nessuna offerta iniziale");
    assert(auctionState.current.deadline === null, "nessun conto alla rovescia finche' non arriva la prima offerta (tempo illimitato)");

    const bidRes = await emitAck(guest, "auction:bid", { amount: 5 });
    assert(bidRes.ok, "offerta dell'ospite accettata");

    const afterBid = await waitForState(host, (s) => s.current?.highestBid === 5);
    assert(afterBid.current.highestBidderName === "Ospite", "il nome del miglior offerente e' corretto");
    assert(afterBid.current.deadline !== null, "la prima offerta accende il conto alla rovescia per ribattere");
    assert(afterBid.current.segmentMs === 5000, "la finestra per ribattere e' quella impostata (5s)");

    const tooLow = await emitAck(host, "auction:bid", { amount: 5 });
    assert(!tooLow.ok, "un'offerta pari alla massima viene rifiutata");

    // --- disconnessione e riconnessione dell'host a meta' asta ---
    // Registrato PRIMA di fare qualunque altra cosa: il conto alla
    // rovescia per ribattere (5s) e' gia' partito da quando l'ospite ha
    // offerto, quindi ogni passo successivo del test mangia tempo utile -
    // se il listener venisse registrato dopo, rischierebbe di perdere la
    // risoluzione di QUESTO giocatore (bug di test gia' trovato una volta,
    // vedi il commento identico nella versione precedente di questo file).
    const resultPromise = new Promise((resolve) => guest.once("auction:result", resolve));

    const hostCreateState = createRes.state;
    host.disconnect();
    await wait(300);
    await waitForState(guest, (s) => s.participants.find((p) => p.name === "Host")?.connected === false);
    assert(true, "gli altri vedono l'host come disconnesso senza che la lobby sparisca");

    const hostReconnect = io(URL, { transports: ["websocket"] });
    await new Promise((r) => hostReconnect.on("connect", r));
    const rejoinRes = await emitAck(hostReconnect, "lobby:rejoin", {
      code,
      pid: hostCreateState.you.pid,
      token: hostCreateState.you.token,
    });
    assert(rejoinRes.ok, "l'host si riaggancia con successo con pid+token salvati");
    assert(rejoinRes.state.isHost, "dopo il rejoin risulta ancora host");

    // --- aspetta che il conto alla rovescia scada e il giocatore venga assegnato ---
    const result = await resultPromise;
    assert(result.sold === true, "il primo giocatore viene venduto (c'era un'offerta)");
    assert(result.buyerName === "Ospite", "va all'ospite, che aveva offerto");

    const nextNomination = await waitForState(hostReconnect, (s) => s.current && s.current.player.name !== result.player.name, 10000);
    assert(nextNomination.current.player.name, `passato al giocatore successivo: ${nextNomination.current.player.name}`);
    assert(nextNomination.current.deadline === null, "anche per il secondo giocatore il tempo e' illimitato finche' nessuno offre");
    const guestSummary = nextNomination.participants.find((p) => p.name === "Ospite");
    assert(guestSummary.remainingBudget === 95, "budget dell'ospite scalato correttamente (100 - 5)");

    // --- ogni rilancio deve riportare il conto alla rovescia a un tempo PIENO, non solo "un po' di piu'" ---
    // Nota: "host" da qui in poi e' il socket VECCHIO, disconnesso apposta
    // sopra per testare la riconnessione - va usato "hostReconnect".
    await emitAck(guest, "auction:bid", { amount: 10 });
    const afterSecondPlayerBid = await waitForState(hostReconnect, (s) => s.current?.highestBid === 10);
    const firstDeadline = afterSecondPlayerBid.current.deadline;

    await wait(3000); // restano ~2s su una finestra di 5s
    const beforeRebid = Date.now();
    const rebidRes = await emitAck(hostReconnect, "auction:bid", { amount: 15 });
    assert(rebidRes.ok, "l'host ribatte a 2s dalla scadenza");
    const afterRebid = await waitForState(guest, (s) => s.current?.highestBid === 15);
    const msLeftAfterRebid = afterRebid.current.deadline - beforeRebid;
    assert(msLeftAfterRebid > 4000, `il rilancio riporta il conto a una finestra PIENA (restano ${msLeftAfterRebid}ms, non i ~2000ms residui)`);
    assert(afterRebid.current.deadline > firstDeadline, "la nuova scadenza e' successiva a quella precedente");
    assert(afterRebid.current.segmentMs === 5000, "segmentMs resta la durata piena della finestra (5s) ad ogni rilancio");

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
