"use strict";

const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const lobbyManager = require("./lobbyManager");

const PORT = process.env.PORT || 3000;
const ALL_PLAYERS = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "players.json"), "utf-8"));

// Pausa dopo l'assegnazione di un giocatore prima di aprire le offerte sul
// prossimo: da' il tempo di leggere chi ha preso cosa, non e' solo un
// dettaglio grafico - senza questa pausa il prossimo giocatore comparirebbe
// di scatto e nessuno farebbe in tempo a vedere l'esito precedente.
const RESULT_PAUSE_MS = 4000;

const app = express();
app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const io = new Server(server);

// Un timer di risoluzione per lobby alla volta (Map code -> timeoutHandle),
// tenuto qui e non dentro lobbyManager: la logica di stato dell'asta resta
// pura/testabile, solo la parte "vera" di scheduling (setTimeout) vive qui.
const resolutionTimers = new Map();

function clearResolutionTimer(code) {
  const handle = resolutionTimers.get(code);
  if (handle) {
    clearTimeout(handle);
    resolutionTimers.delete(code);
  }
}

function broadcastState(code) {
  const lobby = lobbyManager.getLobby(code);
  if (!lobby) return;
  for (const participant of lobby.participants.values()) {
    if (participant.socketId) {
      io.to(participant.socketId).emit("lobby:state", lobbyManager.serializeLobby(lobby, participant.pid));
    }
  }
}

// Programma la risoluzione del giocatore attualmente in asta al momento
// giusto. Se nel frattempo una nuova offerta ha spostato la scadenza
// (anti-snipe, vedi lobbyManager), il timer scatta comunque all'orario
// vecchio ma si accorge che non e' ancora ora e si riprogramma da solo
// sulla nuova scadenza, invece di risolvere in anticipo.
function scheduleResolution(code) {
  const lobby = lobbyManager.getLobby(code);
  if (!lobby || !lobby.current) return;
  clearResolutionTimer(code);
  const msLeft = Math.max(0, lobby.current.deadline - Date.now());
  resolutionTimers.set(
    code,
    setTimeout(() => onResolutionDue(code), msLeft)
  );
}

function onResolutionDue(code) {
  const lobby = lobbyManager.getLobby(code);
  if (!lobby || !lobby.current) return;
  if (Date.now() < lobby.current.deadline) {
    scheduleResolution(code);
    return;
  }

  const { result } = lobbyManager.resolveCurrentNomination(code);
  broadcastState(code);
  io.to(code).emit("auction:result", result);

  resolutionTimers.set(
    code,
    setTimeout(() => {
      const adv = lobbyManager.advanceQueue(code);
      if (!adv.ok) return;
      broadcastState(code);
      if (adv.finished) {
        io.to(code).emit("auction:finished");
        clearResolutionTimer(code);
        return;
      }
      scheduleResolution(code);
    }, RESULT_PAUSE_MS)
  );
}

io.on("connection", (socket) => {
  // socket.data.code / .pid vengono impostati solo dopo create/join/rejoin
  // andati a buon fine: prima di allora il socket non appartiene a nessuna
  // lobby, ed e' cosi' che distinguiamo un client "nuovo" da uno gia' dentro.

  socket.on("lobby:create", ({ hostName } = {}, ack) => {
    const name = (hostName || "").trim();
    if (!name) return ack?.({ ok: false, error: "Serve un nome." });

    const { lobby, participant } = lobbyManager.createLobby(socket.id, name.slice(0, 30));
    socket.join(lobby.code);
    socket.data.code = lobby.code;
    socket.data.pid = participant.pid;
    ack?.({ ok: true, state: lobbyManager.serializeLobby(lobby, participant.pid) });
  });

  socket.on("lobby:join", ({ code, name, isSpectator } = {}, ack) => {
    const result = lobbyManager.joinLobby(code, socket.id, name, !!isSpectator);
    if (!result.ok) return ack?.({ ok: false, error: result.error });

    socket.join(result.lobby.code);
    socket.data.code = result.lobby.code;
    socket.data.pid = result.participant.pid;
    ack?.({ ok: true, state: lobbyManager.serializeLobby(result.lobby, result.participant.pid) });
    broadcastState(result.lobby.code);
  });

  socket.on("lobby:rejoin", ({ code, pid, token } = {}, ack) => {
    const result = lobbyManager.rejoinLobby(code, socket.id, pid, token);
    if (!result.ok) return ack?.({ ok: false, error: result.error });

    socket.join(result.lobby.code);
    socket.data.code = result.lobby.code;
    socket.data.pid = result.participant.pid;
    ack?.({ ok: true, state: lobbyManager.serializeLobby(result.lobby, result.participant.pid) });
    broadcastState(result.lobby.code);
  });

  socket.on("lobby:updateSettings", (settings = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.updateSettings(code, pid, settings);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
  });

  socket.on("lobby:start", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.startAuction(code, pid, ALL_PLAYERS);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
    const adv = lobbyManager.advanceQueue(code);
    if (adv.ok && !adv.finished) {
      broadcastState(code);
      scheduleResolution(code);
    }
  });

  socket.on("auction:bid", ({ amount } = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.placeBid(code, pid, Number(amount));
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
    if (result.extended) scheduleResolution(code);
  });

  socket.on("auction:pause", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.pauseAuction(code, pid);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    clearResolutionTimer(code); // il countdown resta congelato finche' non arriva auction:resume
    ack?.({ ok: true });
    broadcastState(code);
  });

  socket.on("auction:resume", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.resumeAuction(code, pid);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
    scheduleResolution(code);
  });

  socket.on("auction:undo", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.undoLastSale(code, pid);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    if (result.needsAdvance) {
      // L'asta era gia' finita (o senza nomina attiva per qualche motivo):
      // riportare indietro l'ultima vendita non basta, serve rimettere in
      // moto la coda perche' torni a esserci un giocatore in asta.
      const adv = lobbyManager.advanceQueue(code);
      broadcastState(code);
      if (adv.ok && !adv.finished) scheduleResolution(code);
    } else {
      broadcastState(code);
    }
  });

  socket.on("lobby:importPlayers", ({ csvText } = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.importPlayers(code, pid, csvText || "");
    if (!result.ok) return ack?.({ ok: false, error: result.error, errors: result.errors });
    ack?.({ ok: true, count: result.players ? result.players.length : 0, errors: result.errors || [] });
    broadcastState(code);
  });

  socket.on("disconnect", () => {
    const { code } = socket.data;
    if (!code) return;
    const result = lobbyManager.markDisconnected(code, socket.id);
    if (!result) return;
    if (result.deleted) {
      io.to(code).emit("lobby:closed", { reason: "L'host ha lasciato la lobby prima dell'inizio dell'asta." });
      clearResolutionTimer(code);
      return;
    }
    broadcastState(code);
  });
});

server.listen(PORT, () => {
  console.log(`Asta del fantacalcio in ascolto su porta ${PORT}`);
});
