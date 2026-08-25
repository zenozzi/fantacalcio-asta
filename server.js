"use strict";

const path = require("path");
const fs = require("fs");
const http = require("http");
const express = require("express");
const { Server } = require("socket.io");
const lobbyManager = require("./lobbyManager");

const PORT = process.env.PORT || 3000;
const ALL_PLAYERS = JSON.parse(fs.readFileSync(path.join(__dirname, "data", "players.json"), "utf-8"));

// Credenziali per sbloccare le impostazioni della lobby (non la creazione
// della lobby in se', solo il pannello impostazioni): lette da variabili
// d'ambiente, con questi valori di default SOLO per lo sviluppo in locale.
// Deliberatamente non scritte come stringa fissa nel codice: questo file
// finisce su un repository Git che potresti voler condividere o rendere
// pubblico in futuro, mentre le vere credenziali da usare online vanno
// impostate come variabili d'ambiente nel pannello di Render (o dovunque
// venga fatto il deploy) - vedi README.
const HOST_USERNAME = process.env.HOST_USERNAME || "zenozzi";
const HOST_PASSWORD = process.env.HOST_PASSWORD || "zenofanta";

// Pausa dopo l'assegnazione di un giocatore prima di aprire le offerte sul
// prossimo: da' il tempo di leggere chi ha preso cosa, non e' solo un
// dettaglio grafico - senza questa pausa il prossimo giocatore comparirebbe
// di scatto e nessuno farebbe in tempo a vedere l'esito precedente.
const RESULT_PAUSE_MS = 4000;

// --- Consigliere AI (Groq), disponibile in pausa -------------------------
//
// Groq offre un'API compatibile con il formato "chat completions" di
// OpenAI (stessa forma di richiesta/risposta), gratuita entro limiti
// generosi, su modelli open-source veloci - per questo qui non serve
// nessuna libreria in piu': il fetch nativo di Node (disponibile da solo
// dalla v18) basta. La chiave la mette l'host nelle Impostazioni (vedi
// lobbyManager.setAdvisorApiKey): non e' mai codificata qui.
const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "llama-3.3-70b-versatile";
const GROQ_TIMEOUT_MS = 20000;

function formatPlayerList(players) {
  if (!players.length) return "(nessuno rimasto in questo ruolo)";
  return players.map((p) => `${p.name} (${p.team}, ${p.price})`).join(", ");
}

// Costruisce il prompt usando SOLO dati veri della lobby (budget rimasto,
// rosa gia' fatta, giocatori DAVVERO ancora in coda): l'istruzione di non
// inventare nomi fuori da questa lista e' esplicita, stesso principio
// "meglio onesto che convincente" gia' visto altrove in questo genere di
// funzionalita' (l'AI non ha modo di sapere chi e' gia' stato venduto se
// non glielo diciamo noi).
function buildAdvisorPrompt(context, question) {
  const lang = context.language === "en" ? "en" : "it";
  const roleNames = { P: lang === "en" ? "Goalkeepers" : "Portieri", D: lang === "en" ? "Defenders" : "Difensori", C: lang === "en" ? "Midfielders" : "Centrocampisti", A: lang === "en" ? "Forwards" : "Attaccanti" };

  const rosterLines = Object.keys(context.squadCounts).map((role) => {
    const owned = context.squadCounts[role];
    const slot = context.enforceRoster ? context.squadSlots[role] : null;
    return `${roleNames[role]}: ${owned}${slot !== null ? `/${slot}` : ""}`;
  });

  const availableLines = Object.keys(context.remainingByRole).map(
    (role) => `${roleNames[role]}: ${formatPlayerList(context.remainingByRole[role])}`
  );

  const system =
    lang === "en"
      ? "You are a sharp, concise fantasy-football auction advisor. Answer in English, in 3-5 direct sentences, no markdown. Base your suggestion ONLY on the real players listed below (still available in this auction) - never invent or suggest a name that is not in that list."
      : "Sei un consulente esperto di aste di fantacalcio, diretto e concreto. Rispondi in italiano, in 3-5 frasi dirette, senza markdown. Basa il consiglio SOLO sui giocatori veri elencati sotto (ancora disponibili in questa asta): non inventare mai un nome che non e' in quella lista.";

  const user =
    `${lang === "en" ? "My remaining budget" : "Il mio budget rimasto"}: ${context.remainingBudget}\n` +
    `${lang === "en" ? "My squad so far" : "La mia rosa finora"}: ${rosterLines.join(" · ")}\n` +
    `${lang === "en" ? "Players still available in the auction, by role" : "Giocatori ancora disponibili in asta, per ruolo"}:\n${availableLines.join("\n")}\n\n` +
    `${lang === "en" ? "Question" : "Domanda"}: ${question}`;

  return { system, user };
}

async function askGroqAdvisor(apiKey, context, question) {
  const { system, user } = buildAdvisorPrompt(context, question);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GROQ_TIMEOUT_MS);
  try {
    const resp = await fetch(GROQ_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
        max_tokens: 350,
        temperature: 0.4,
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => "");
      throw new Error(`Groq ha risposto con errore ${resp.status}: ${errBody.slice(0, 200)}`);
    }
    const data = await resp.json();
    const answer = data?.choices?.[0]?.message?.content?.trim();
    if (!answer) throw new Error("Risposta vuota da Groq.");
    return answer;
  } finally {
    clearTimeout(timeout);
  }
}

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
// giusto. Se nel frattempo una nuova offerta ha spostato la scadenza, il
// timer scatta comunque all'orario vecchio ma si accorge che non e'
// ancora ora e si riprogramma da solo sulla nuova scadenza, invece di
// risolvere in anticipo. Se deadline e' null (nessuna offerta ancora
// arrivata: tempo illimitato per aprire le offerte, vedi lobbyManager),
// non programma proprio nessun timer - resta cosi' finche' una vera
// offerta non arriva e richiama questa funzione da capo.
function scheduleResolution(code) {
  const lobby = lobbyManager.getLobby(code);
  clearResolutionTimer(code);
  if (!lobby || !lobby.current || lobby.current.deadline === null) return;
  const msLeft = Math.max(0, lobby.current.deadline - Date.now());
  resolutionTimers.set(
    code,
    setTimeout(() => onResolutionDue(code), msLeft)
  );
}

// Condivisa tra la risoluzione automatica (timer scaduto) e quella
// manuale (l'host che forza il passaggio al giocatore successivo, vedi
// auction:skip): risolve chi porta a casa il giocatore in asta (o lo
// segna invenduto), lo annuncia, aspetta un attimo perche' si legga
// l'esito, poi passa avanti nella coda.
function resolveAndAdvance(code) {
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

function onResolutionDue(code) {
  const lobby = lobbyManager.getLobby(code);
  if (!lobby || !lobby.current) return;
  if (Date.now() < lobby.current.deadline) {
    scheduleResolution(code);
    return;
  }
  resolveAndAdvance(code);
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

  // Sblocca il pannello impostazioni per QUESTO socket (non per la lobby
  // intera: chi si riconnette deve autenticarsi di nuovo, apposta - non e'
  // pensato come un vero sistema di account, solo come una serratura in
  // piu' per non far toccare le impostazioni a chi prende in mano il
  // telefono/PC dell'host per un attimo). Un piccolo limite di tentativi
  // per socket, non per bloccare un attaccante serio (le credenziali sono
  // fisse e note all'host) ma per non lasciare un campo aperto a tentativi
  // automatici illimitati.
  socket.data.settingsAuthAttempts = 0;
  socket.on("host:authenticateSettings", ({ username, password } = {}, ack) => {
    socket.data.settingsAuthAttempts = (socket.data.settingsAuthAttempts || 0) + 1;
    if (socket.data.settingsAuthAttempts > 10) {
      return ack?.({ ok: false, error: "Troppi tentativi, riprova piu' tardi." });
    }
    if (username === HOST_USERNAME && password === HOST_PASSWORD) {
      socket.data.settingsAuthed = true;
      return ack?.({ ok: true });
    }
    ack?.({ ok: false, error: "Username o password errati." });
  });

  socket.on("lobby:updateSettings", (settings = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    if (!socket.data.settingsAuthed) return ack?.({ ok: false, error: "Devi prima sbloccare le impostazioni." });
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
    // Ogni offerta valida (ri)accende il conto alla rovescia per
    // "ribattere" (vedi placeBid): va sempre riprogrammato, non solo
    // quando "estende" qualcosa - non esiste piu' un tempo massimo da
    // estendere, questo E' l'unico timer.
    scheduleResolution(code);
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

  // Con tempo illimitato per aprire le offerte, un giocatore su cui
  // nessuno puo'/vuole offrire resterebbe in asta per sempre senza un
  // modo per forzare il passaggio - questo e' quel modo.
  socket.on("auction:skip", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.forceResolveCurrent(code, pid);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    clearResolutionTimer(code); // se c'era un countdown in corso, l'abbiamo appena risolto a mano
    resolveAndAdvance(code);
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
    if (!socket.data.settingsAuthed) return ack?.({ ok: false, error: "Devi prima sbloccare le impostazioni." });
    const result = lobbyManager.importPlayers(code, pid, csvText || "");
    if (!result.ok) return ack?.({ ok: false, error: result.error, errors: result.errors });
    ack?.({ ok: true, count: result.players ? result.players.length : 0, errors: result.errors || [] });
    broadcastState(code);
  });

  socket.on("lobby:setAdvisorKey", ({ apiKey } = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    if (!socket.data.settingsAuthed) return ack?.({ ok: false, error: "Devi prima sbloccare le impostazioni." });
    const result = lobbyManager.setAdvisorApiKey(code, pid, apiKey);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
  });

  // Il listone e' pubblico: chiunque sia nella lobby (spettatori compresi,
  // a differenza delle impostazioni) puo' chiederlo, in ogni momento -
  // lobby in attesa, asta in corso, o finita.
  socket.on("lobby:getListone", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const lobby = lobbyManager.getLobby(code);
    if (!lobby) return ack?.({ ok: false, error: "Lobby non trovata." });
    ack?.({ ok: true, players: lobbyManager.buildListone(lobby, ALL_PLAYERS) });
  });

  // Chiunque partecipi (non gli spettatori) puo' chiedere consiglio mentre
  // l'asta e' in pausa, usando la chiave che l'host ha impostato: la
  // risposta va SOLO a chi ha chiesto (ack), non e' trasmessa alla lobby.
  socket.on("advisor:ask", async ({ question } = {}, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const q = (question || "").trim();
    if (!q) return ack?.({ ok: false, error: "Scrivi una domanda." });
    if (q.length > 400) return ack?.({ ok: false, error: "Domanda troppo lunga (max 400 caratteri)." });

    const ctxRes = lobbyManager.buildAdvisorContext(code, pid);
    if (!ctxRes.ok) return ack?.({ ok: false, error: ctxRes.error });

    const lobby = lobbyManager.getLobby(code);
    if (!lobby?.advisorApiKey) return ack?.({ ok: false, error: "Il consigliere AI non e' configurato per questa lobby." });

    try {
      const answer = await askGroqAdvisor(lobby.advisorApiKey, ctxRes.context, q);
      ack?.({ ok: true, answer });
    } catch (e) {
      console.error("[advisor] errore chiamando Groq:", e);
      ack?.({ ok: false, error: "Il consigliere AI non ha risposto (chiave sbagliata, limite raggiunto, o problema di rete). Riprova." });
    }
  });

  // --- Chat vocale: il server fa SOLO da centralino per la segnalazione
  // WebRTC (chi c'e', e passare i messaggi di negoziazione tra due pid
  // specifici) - l'audio vero viaggia sempre direttamente da browser a
  // browser, mai da qui. ------------------------------------------------

  socket.on("voice:join", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    const result = lobbyManager.joinVoice(code, pid);
    if (!result.ok) return ack?.({ ok: false, error: result.error });
    ack?.({ ok: true });
    broadcastState(code);
  });

  socket.on("voice:leave", (_payload, ack) => {
    const { code, pid } = socket.data;
    if (!code || !pid) return ack?.({ ok: false, error: "Non sei in nessuna lobby." });
    lobbyManager.leaveVoice(code, pid);
    ack?.({ ok: true });
    broadcastState(code);
  });

  // Puro inoltro: il server non capisce (e non deve) cosa c'e' dentro
  // "data" (offerte/risposte SDP, candidati ICE) - lo gira e basta al pid
  // destinatario, se e' davvero nella stessa lobby di chi lo manda (cosi'
  // nessuno puo' mandare messaggi di segnalazione a una lobby a cui non
  // appartiene).
  socket.on("voice:signal", ({ to, data } = {}) => {
    const { code, pid } = socket.data;
    if (!code || !pid || !to) return;
    const lobby = lobbyManager.getLobby(code);
    const target = lobby?.participants.get(to);
    if (!target || !target.connected || !target.socketId) return;
    io.to(target.socketId).emit("voice:signal", { from: pid, data });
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
