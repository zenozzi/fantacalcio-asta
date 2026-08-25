"use strict";

// Copre il listone pubblico: accessibile da chiunque (spettatori
// compresi, a differenza delle impostazioni), e che segnali correttamente
// chi e' stato venduto (a chi, per quanto), chi e' in asta ORA, e chi e'
// ancora disponibile.

const { spawn } = require("child_process");
const path = require("path");
const { io } = require("socket.io-client");

const PORT = 4004;
const URL = `http://localhost:${PORT}`;

function log(msg) { console.log(`[listone] ${msg}`); }
function fail(msg) { console.error(`[listone] FAIL: ${msg}`); process.exitCode = 1; }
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
    await emitAck(host, "host:authenticateSettings", { username: "zenozzi", password: "zenofanta" });

    // --- il listone e' consultabile PRIMA ancora che l'asta inizi ---
    const listoneBeforeStart = await emitAck(guest, "lobby:getListone", {});
    assert(listoneBeforeStart.ok, "il listone e' consultabile gia' in lobby, non solo ad asta iniziata");
    assert(listoneBeforeStart.players.length > 0, `il listone integrato ha giocatori (${listoneBeforeStart.players.length})`);
    assert(listoneBeforeStart.players.every((p) => p.status === "available"), "prima dell'asta tutti risultano disponibili");

    const listoneAsSpectator = await emitAck(spectator, "lobby:getListone", {});
    assert(listoneAsSpectator.ok, "il listone e' pubblico: anche uno spettatore puo' consultarlo (a differenza delle impostazioni)");

    await emitAck(host, "lobby:importPlayers", { csvText: "PlayerOne,TeamA,A,10\nPlayerTwo,TeamB,D,10" });

    const startedPromise = waitForState(guest, (s) => s.status === "auction" && s.current);
    await emitAck(host, "lobby:start", {});
    const auctionState = await startedPromise;
    const firstPlayerName = auctionState.current.player.name;

    // --- il giocatore in asta ORA risulta "current" nel listone ---
    const listoneDuringAuction = await emitAck(guest, "lobby:getListone", {});
    const currentEntry = listoneDuringAuction.players.find((p) => p.name === firstPlayerName);
    assert(currentEntry.status === "current", `${firstPlayerName} risulta "current" nel listone mentre e' in asta`);
    const otherEntry = listoneDuringAuction.players.find((p) => p.name !== firstPlayerName);
    assert(otherEntry.status === "available", "l'altro giocatore risulta ancora disponibile");

    // --- dopo la vendita, il listone segnala chi l'ha comprato e per quanto ---
    const resultPromise = new Promise((resolve) => guest.once("auction:result", resolve));
    await emitAck(guest, "auction:bid", { amount: 7 });
    await resultPromise;
    await waitForState(host, (s) => s.current && s.current.player.name !== firstPlayerName, 8000);

    const listoneAfterSale = await emitAck(guest, "lobby:getListone", {});
    const soldEntry = listoneAfterSale.players.find((p) => p.name === firstPlayerName);
    assert(soldEntry.status === "sold", `${firstPlayerName} risulta "sold" dopo la vendita`);
    assert(soldEntry.buyerName === "Ospite" && soldEntry.soldPrice === 7, `il listone mostra chi l'ha comprato (${soldEntry.buyerName}) e per quanto (${soldEntry.soldPrice})`);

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
