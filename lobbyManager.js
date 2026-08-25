"use strict";

const crypto = require("crypto");

// Stato di tutte le lobby in memoria: si azzera se il server si riavvia,
// va bene per una serata di asta, non serve un database vero per questo.
const lobbies = new Map();

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // niente 0/O/1/I, si confondono a voce/a schermo
const CODE_LENGTH = 5;

// Composizione classica di una rosa da fantacalcio (3 portieri, 8 difensori,
// 8 centrocampisti, 6 attaccanti = 25 giocatori): usata come default quando
// l'host attiva "rispetta i ruoli", non e' un vincolo del gioco in se'.
const DEFAULT_SQUAD_SLOTS = { P: 3, D: 8, C: 8, A: 6 };

const DEFAULT_SETTINGS = {
  leagues: ["Serie A"],
  budget: 500,
  // Nessun tempo massimo per aprire le offerte su un giocatore (come
  // un'asta vera dal vivo: si aspetta finche' qualcuno non parte): il
  // conto alla rovescia parte SOLO alla prima offerta, e si azzera ad
  // ogni rilancio - vedi placeBid/advanceQueue piu' sotto. rebidSeconds
  // e' quella finestra ("tempo per ribattere"), non un tempo totale.
  rebidSeconds: 5,
  order: "expensive_first", // expensive_first | cheap_first | strong_first | weak_first | random
  language: "it",
  minIncrement: 1,
  enforceRoster: false, // se true, nessuno puo' offrire su un ruolo che ha gia' completato
  squadSlots: { ...DEFAULT_SQUAD_SLOTS },
};

const ORDER_LABELS = new Set(["expensive_first", "cheap_first", "strong_first", "weak_first", "random"]);
const LEAGUE_LABELS = new Set(["Serie A", "Champions League"]);
const ROLE_LABELS = new Set(["P", "D", "C", "A"]);

function generateCode() {
  let code;
  do {
    code = "";
    for (let i = 0; i < CODE_LENGTH; i++) {
      code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    }
  } while (lobbies.has(code));
  return code;
}

// Ogni partecipante ha un'identita' stabile (pid) separata dal socketId di
// turno: il socketId cambia ad ogni riconnessione (wifi che salta, telefono
// che si blocca, pagina ricaricata per sbaglio durante un'asta lunga una
// serata intera - scenario reale, non raro), ma il pid e il token restano
// gli stessi, cosi' chi si riconnette puo' recuperare il proprio budget e
// la propria rosa invece di perderli o essere scambiato per un nuovo utente.
function makeParticipant(name, budget, isSpectator) {
  return {
    pid: crypto.randomUUID(),
    token: crypto.randomUUID(),
    name,
    socketId: null,
    budget,
    remainingBudget: budget,
    squad: [],
    connected: true,
    isSpectator: !!isSpectator,
  };
}

function createLobby(socketId, hostName) {
  const code = generateCode();
  const host = makeParticipant(hostName, DEFAULT_SETTINGS.budget);
  host.socketId = socketId;

  const lobby = {
    code,
    hostPid: host.pid,
    status: "lobby", // lobby | auction | finished
    settings: { ...DEFAULT_SETTINGS, squadSlots: { ...DEFAULT_SETTINGS.squadSlots } },
    participants: new Map([[host.pid, host]]), // pid -> participant
    queue: [],
    current: null, // { player, highestBid, highestBidderPid, deadline, segmentMs }
    soldLog: [],
    paused: false,
    pausedRemainingMs: null,
    customPlayers: null, // se l'host importa un CSV, sostituisce ALL_PLAYERS per questa lobby
    // Chiave API del consigliere AI (Groq): vive SOLO qui, MAI dentro
    // "settings" (che viene spedito per intero a tutti i client con
    // serializeLobby) e MAI incluso lei stessa nella vista serializzata -
    // altrimenti chiunque nella lobby potrebbe leggerla dal traffico di
    // rete e usarla per conto suo. Solo un booleano "e' impostata o no"
    // arriva ai client, vedi serializeLobby piu' sotto.
    advisorApiKey: null,
    // Chi ha attivato la chat vocale in questo momento (pid -> true): solo
    // per coordinare CHI deve connettersi a CHI (segnalazione WebRTC) - il
    // vero audio non passa mai dal server, va diretto da browser a
    // browser una volta stabilita la connessione. Vedi voice:join/leave
    // in server.js.
    voicePids: new Set(),
  };
  lobbies.set(code, lobby);
  return { lobby, participant: host };
}

function getLobby(code) {
  return lobbies.get((code || "").toUpperCase());
}

function findPidBySocket(lobby, socketId) {
  for (const p of lobby.participants.values()) {
    if (p.socketId === socketId) return p.pid;
  }
  return null;
}

function joinLobby(code, socketId, name, isSpectator) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Nessuna lobby con questo codice." };
  if (lobby.status !== "lobby") return { ok: false, error: "L'asta di questa lobby e' gia' iniziata." };
  if (!name || !name.trim()) return { ok: false, error: "Serve un nome." };

  const participant = makeParticipant(name.trim().slice(0, 30), lobby.settings.budget, isSpectator);
  participant.socketId = socketId;
  lobby.participants.set(participant.pid, participant);
  return { ok: true, lobby, participant };
}

// Riaggancia una connessione persa: il client manda il token salvato in
// locale (localStorage), non il pid, cosi' un estraneo non puo' "rubare"
// il posto di qualcun altro solo indovinando/vedendo il codice lobby.
function rejoinLobby(code, socketId, pid, token) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Nessuna lobby con questo codice." };
  const participant = lobby.participants.get(pid);
  if (!participant || participant.token !== token) {
    return { ok: false, error: "Non riconosco questa sessione in questa lobby." };
  }
  participant.socketId = socketId;
  participant.connected = true;
  return { ok: true, lobby, participant };
}

function deleteLobby(code) {
  lobbies.delete(code);
}

function markDisconnected(code, socketId) {
  const lobby = getLobby(code);
  if (!lobby) return null;
  const pid = findPidBySocket(lobby, socketId);
  if (!pid) return null;
  const participant = lobby.participants.get(pid);
  participant.connected = false;
  participant.socketId = null;
  // Se il socket cade, la connessione WebRTC vera cade con lui (era legata
  // a quella sessione): va tolto dal roster vocale, altrimenti gli altri
  // continuerebbero a vederlo come "in chiamata" per sempre. Se si
  // riconnette, deve riattivare la chat vocale lui stesso (nuova
  // connessione, non puo' essere ripristinata da sola).
  const wasInVoice = lobby.voicePids.delete(pid);
  // Se se ne va l'host prima che l'asta cominci, la lobby non ha piu' senso:
  // nessun altro puo' cambiare le impostazioni o avviare l'asta. Ad asta
  // gia' iniziata invece si tiene in vita: l'host puo' solo riconnettersi
  // (vedi rejoinLobby), non serve annullare tutto per un drop temporaneo.
  if (pid === lobby.hostPid && lobby.status === "lobby") {
    lobbies.delete(lobby.code);
    return { lobby, deleted: true };
  }
  return { lobby, deleted: false, pid, wasInVoice };
}

function updateSettings(code, pid, partialSettings) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo chi ha creato la lobby puo' cambiare le impostazioni." };
  if (lobby.status !== "lobby") return { ok: false, error: "Non puoi cambiare le impostazioni ad asta iniziata." };

  const next = { ...lobby.settings };

  if (Array.isArray(partialSettings.leagues)) {
    const leagues = partialSettings.leagues.filter((l) => LEAGUE_LABELS.has(l));
    if (leagues.length > 0) next.leagues = leagues;
  }
  if (Number.isFinite(partialSettings.budget) && partialSettings.budget >= 50 && partialSettings.budget <= 5000) {
    next.budget = Math.round(partialSettings.budget);
  }
  if (Number.isFinite(partialSettings.rebidSeconds) && partialSettings.rebidSeconds >= 3 && partialSettings.rebidSeconds <= 60) {
    next.rebidSeconds = Math.round(partialSettings.rebidSeconds);
  }
  if (typeof partialSettings.order === "string" && ORDER_LABELS.has(partialSettings.order)) {
    next.order = partialSettings.order;
  }
  if (partialSettings.language === "it" || partialSettings.language === "en") {
    next.language = partialSettings.language;
  }
  if (Number.isFinite(partialSettings.minIncrement) && partialSettings.minIncrement >= 1 && partialSettings.minIncrement <= 100) {
    next.minIncrement = Math.round(partialSettings.minIncrement);
  }
  if (typeof partialSettings.enforceRoster === "boolean") {
    next.enforceRoster = partialSettings.enforceRoster;
  }
  if (partialSettings.squadSlots && typeof partialSettings.squadSlots === "object") {
    const slots = { ...next.squadSlots };
    for (const role of ROLE_LABELS) {
      const value = partialSettings.squadSlots[role];
      if (Number.isFinite(value) && value >= 0 && value <= 20) slots[role] = Math.round(value);
    }
    next.squadSlots = slots;
  }

  lobby.settings = next;
  // Il budget di partenza vale per tutti finche' l'asta non e' iniziata:
  // se l'host lo cambia mentre si e' ancora in lobby, si riflette subito
  // su chi si e' gia' unito (nessuno ha ancora speso nulla).
  for (const participant of lobby.participants.values()) {
    participant.budget = next.budget;
    participant.remainingBudget = next.budget;
  }
  return { ok: true, lobby };
}

function buildQueue(players, settings, ignoreLeagueFilter) {
  const pool = ignoreLeagueFilter ? players : players.filter((p) => settings.leagues.includes(p.league));
  const sorted = [...pool];
  switch (settings.order) {
    case "expensive_first":
    case "strong_first":
      sorted.sort((a, b) => b.price - a.price);
      break;
    case "cheap_first":
    case "weak_first":
      sorted.sort((a, b) => a.price - b.price);
      break;
    case "random":
    default:
      for (let i = sorted.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [sorted[i], sorted[j]] = [sorted[j], sorted[i]];
      }
  }
  return sorted;
}

function startAuction(code, pid, allPlayers) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo chi ha creato la lobby puo' avviare l'asta." };
  if (lobby.status !== "lobby") return { ok: false, error: "L'asta e' gia' iniziata." };
  const activeParticipants = [...lobby.participants.values()].filter((p) => p.connected && !p.isSpectator);
  if (activeParticipants.length < 1) return { ok: false, error: "Serve almeno un partecipante che non sia solo spettatore." };

  lobby.queue = lobby.customPlayers
    ? buildQueue(lobby.customPlayers, lobby.settings, true)
    : buildQueue(allPlayers, lobby.settings, false);
  if (lobby.queue.length === 0) return { ok: false, error: "Nessun giocatore disponibile con questi filtri." };
  lobby.status = "auction";
  lobby.soldLog = [];
  return { ok: true, lobby };
}

const CSV_ROLE_ALIASES = {
  P: "P", POR: "P", PORTIERE: "P", GK: "P", G: "P",
  D: "D", DIF: "D", DIFENSORE: "D", DEF: "D",
  C: "C", CEN: "C", CENTROCAMPISTA: "C", MID: "C", M: "C",
  A: "A", ATT: "A", ATTACCANTE: "A", FWD: "A", F: "A",
};

const MAX_CSV_PLAYERS = 1000;

// Legge un CSV incollato dall'host (nome,squadra,ruolo,quotazione — l'intestazione
// e' opzionale, viene riconosciuta e saltata da sola) e lo trasforma nella
// stessa forma dei giocatori integrati, cosi' il resto del motore d'asta
// (buildQueue, l'ordine di chiamata, ecc.) non deve sapere se i giocatori
// vengono dal file incorporato o da un listone vero incollato dall'host.
// Non solleva mai un'eccezione su righe singole malformate: le salta e le
// segnala, invece di far fallire l'intero import per un errore di battitura
// in una riga su cento.
function parseCsvPlayers(csvText) {
  const lines = (csvText || "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const errors = [];
  const players = [];

  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].split(",").map((c) => c.trim());
    if (i === 0 && /nome|name/i.test(cols[0] || "")) continue; // intestazione, si salta

    if (cols.length < 4) {
      errors.push(`Riga ${i + 1}: servono 4 colonne (nome,squadra,ruolo,quotazione), trovate ${cols.length}.`);
      continue;
    }
    const [name, team, roleRaw, priceRaw] = cols;
    const role = CSV_ROLE_ALIASES[roleRaw.toUpperCase()];
    const price = Number(priceRaw.replace(",", "."));

    if (!name) { errors.push(`Riga ${i + 1}: nome mancante.`); continue; }
    if (!role) { errors.push(`Riga ${i + 1}: ruolo "${roleRaw}" non riconosciuto (usa P, D, C o A).`); continue; }
    if (!Number.isFinite(price) || price <= 0) { errors.push(`Riga ${i + 1}: quotazione "${priceRaw}" non valida.`); continue; }
    if (players.length >= MAX_CSV_PLAYERS) { errors.push(`Superato il limite di ${MAX_CSV_PLAYERS} giocatori, il resto e' stato ignorato.`); break; }

    players.push({ name, team: team || "-", role, league: "Import", price });
  }

  return { players, errors };
}

function importPlayers(code, pid, csvText) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' importare i giocatori." };
  if (lobby.status !== "lobby") return { ok: false, error: "Non puoi importare giocatori ad asta iniziata." };

  if (!csvText || !csvText.trim()) {
    lobby.customPlayers = null; // testo vuoto = torna al listone integrato
    return { ok: true, lobby, players: null, errors: [] };
  }

  const { players, errors } = parseCsvPlayers(csvText);
  if (players.length === 0) {
    return { ok: false, error: "Nessun giocatore valido trovato nel testo incollato.", errors };
  }
  lobby.customPlayers = players;
  return { ok: true, lobby, players, errors };
}

// Passa al prossimo giocatore in coda e apre le offerte, oppure chiude
// l'asta se la coda e' finita. Non gestisce da sola il timer vero (setTimeout):
// chi chiama (server.js) decide quando richiamarla, cosi' questo modulo
// resta senza effetti collaterali legati al tempo reale, piu' facile da
// seguire e da testare a parte.
// Vero solo se "rispetta i ruoli" e' attivo E ogni partecipante non-spettatore
// (anche se scollegato in questo momento: la sua rosa resta valida) ha gia'
// riempito quel ruolo: a quel punto nominare ancora un giocatore di quel
// ruolo sarebbe solo tempo sprecato, nessuno potrebbe comunque offrire.
function roleFullForEveryone(lobby, role) {
  if (!lobby.settings.enforceRoster) return false;
  const slot = lobby.settings.squadSlots[role] ?? Infinity;
  const bidders = [...lobby.participants.values()].filter((p) => !p.isSpectator);
  if (bidders.length === 0) return false;
  return bidders.every((p) => p.squad.filter((x) => x.role === role).length >= slot);
}

function advanceQueue(code) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };

  // Salta in blocco tutti i giocatori in testa alla coda il cui ruolo e'
  // gia' pieno per tutti: restano segnati nello storico (con "skipped: true",
  // vedi sotto) cosi' l'host capisce perche' non sono mai stati messi
  // all'asta, invece di sparire senza spiegazione.
  const skipped = [];
  while (lobby.queue.length > 0 && roleFullForEveryone(lobby, lobby.queue[0].role)) {
    skipped.push(lobby.queue.shift());
  }
  for (const player of skipped) {
    lobby.soldLog.unshift({ sold: false, skipped: true, player });
  }

  if (lobby.queue.length === 0) {
    lobby.status = "finished";
    lobby.current = null;
    return { ok: true, lobby, finished: true, skipped };
  }

  const player = lobby.queue.shift();
  lobby.current = {
    player,
    highestBid: 0,
    highestBidderPid: null,
    // Nessun conto alla rovescia finche' non arriva la prima offerta:
    // tempo illimitato per aprire le offerte su questo giocatore, come in
    // un'asta vera dal vivo. deadline/segmentMs restano null finche'
    // placeBid non registra la prima offerta (vedi sotto), che e' anche
    // l'unico posto dove il countdown viene (ri)acceso, sempre alla
    // stessa durata (settings.rebidSeconds): ogni rilancio, primo o
    // decimo che sia, riparte da quella stessa finestra piena.
    deadline: null,
    segmentMs: null,
  };
  return { ok: true, lobby, finished: false, skipped };
}

// Se nessuno ha alzato entro il tempo, il giocatore resta invenduto e si
// passa avanti. Se qualcuno ha offerto, va al miglior offerente e gli
// scala il budget.
function resolveCurrentNomination(code) {
  const lobby = getLobby(code);
  if (!lobby || !lobby.current) return { ok: false, error: "Nessuna asta in corso per questo giocatore." };

  const { player, highestBid, highestBidderPid } = lobby.current;
  let result;
  if (highestBidderPid && lobby.participants.has(highestBidderPid)) {
    const buyer = lobby.participants.get(highestBidderPid);
    buyer.remainingBudget -= highestBid;
    buyer.squad.push({ ...player, price: highestBid });
    result = { sold: true, player, price: highestBid, buyerName: buyer.name, buyerPid: highestBidderPid };
  } else {
    result = { sold: false, player };
  }
  lobby.soldLog.unshift(result);
  lobby.current = null;
  return { ok: true, lobby, result };
}

// Con tempo illimitato per aprire le offerte (vedi advanceQueue/placeBid),
// non c'e' piu' nessun timeout automatico che faccia passare avanti da
// solo un giocatore su cui nessuno offre (es. tutti hanno gia' completato
// quel ruolo, o semplicemente nessuno lo vuole): serve un modo per l'host
// di forzare il passaggio, altrimenti l'asta resterebbe bloccata li' per
// sempre. Questa funzione fa SOLO da controllo permessi/stato: la vera
// risoluzione (chi se lo aggiudica, se qualcuno aveva offerto) resta
// resolveCurrentNomination, richiamata da chi chiama questa (server.js),
// per non risolvere due volte lo stesso giocatore.
function forceResolveCurrent(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' passare al giocatore successivo." };
  if (lobby.status !== "auction" || !lobby.current) return { ok: false, error: "Nessuna asta in corso in questo momento." };
  return { ok: true, lobby };
}

function placeBid(code, pid, amount) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (lobby.status !== "auction" || !lobby.current) return { ok: false, error: "Nessuna asta in corso in questo momento." };
  if (lobby.paused) return { ok: false, error: "L'asta e' in pausa." };
  const bidder = lobby.participants.get(pid);
  if (!bidder || !bidder.connected) return { ok: false, error: "Non fai parte di questa lobby." };
  if (bidder.isSpectator) return { ok: false, error: "Sei in modalita' spettatore, non puoi offrire." };
  if (!Number.isFinite(amount)) return { ok: false, error: "Offerta non valida." };
  if (pid === lobby.current.highestBidderPid) return { ok: false, error: "Sei gia' tu il miglior offerente." };

  if (lobby.settings.enforceRoster) {
    const role = lobby.current.player.role;
    const slot = lobby.settings.squadSlots[role] ?? Infinity;
    const owned = bidder.squad.filter((p) => p.role === role).length;
    if (owned >= slot) return { ok: false, error: `Hai gia' completato il ruolo (${role}): ${owned}/${slot}.` };
  }

  const bid = Math.round(amount);
  const startingBid = Math.max(1, lobby.settings.minIncrement);
  const floor = lobby.current.highestBid === 0 ? startingBid : lobby.current.highestBid + lobby.settings.minIncrement;
  if (bid < floor) return { ok: false, error: `L'offerta minima ora e' ${floor}.` };
  if (bid > bidder.remainingBudget) return { ok: false, error: "Non hai abbastanza budget rimasto." };

  lobby.current.highestBid = bid;
  lobby.current.highestBidderPid = pid;

  // Ogni offerta valida - la prima come la decima - (ri)accende il conto
  // alla rovescia per "ribattere", sempre alla stessa durata piena: e'
  // l'unico timer che esiste in questa asta, non un'estensione di un
  // tempo massimo che non c'e' piu'.
  const windowMs = lobby.settings.rebidSeconds * 1000;
  lobby.current.deadline = Date.now() + windowMs;
  lobby.current.segmentMs = windowMs;

  return { ok: true, lobby, bidderName: bidder.name };
}

// Congela il countdown del giocatore in asta (es. serve una pausa bagno,
// qualcuno deve rispondere al telefono): memorizza quanto tempo mancava,
// cosi' resumeAuction puo' ripartire esattamente da li' invece che dal
// tempo pieno. Chi chiama (server.js) deve anche fermare il vero
// setTimeout, questa funzione aggiorna solo lo stato.
function pauseAuction(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' mettere in pausa l'asta." };
  if (lobby.status !== "auction" || !lobby.current) return { ok: false, error: "Nessuna asta in corso da mettere in pausa." };
  if (lobby.paused) return { ok: false, error: "L'asta e' gia' in pausa." };

  lobby.paused = true;
  // Se non e' ancora arrivata nessuna offerta, deadline e' null: non c'e'
  // nessun countdown vero da congelare, e non ce ne deve inventare uno -
  // resumeAuction, vedendo pausedRemainingMs a null, sa di dover
  // semplicemente lasciare deadline a null (si riprende ad aspettare
  // un'offerta, esattamente come prima della pausa).
  lobby.pausedRemainingMs = lobby.current.deadline !== null ? Math.max(0, lobby.current.deadline - Date.now()) : null;
  return { ok: true, lobby };
}

function resumeAuction(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' riprendere l'asta." };
  if (!lobby.paused || !lobby.current) return { ok: false, error: "L'asta non e' in pausa." };

  lobby.current.deadline = lobby.pausedRemainingMs !== null ? Date.now() + lobby.pausedRemainingMs : null;
  lobby.paused = false;
  lobby.pausedRemainingMs = null;
  return { ok: true, lobby };
}

// Rimedio per l'errore piu' comune di chi conduce un'asta dal vivo: un
// clic sbagliato, un'offerta letta male a voce, un nome capito storto.
// Riporta indietro SOLO l'ultima vendita/non-vendita registrata (rimborsa
// il budget e toglie il giocatore dalla rosa se era stato venduto) e lo
// rimette in cima alla coda, cosi' torna a disposizione appena finisce
// (o subito, se l'asta era gia' finita) la chiamata in corso. Non tocca
// nulla di precedente: solo l'ultima riga dello storico vendite.
function undoLastSale(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' annullare l'ultima vendita." };
  if (lobby.status === "lobby") return { ok: false, error: "L'asta non e' ancora iniziata." };
  const last = lobby.soldLog[0];
  if (!last) return { ok: false, error: "Non c'e' nessuna vendita da annullare." };

  if (last.sold) {
    const buyer = lobby.participants.get(last.buyerPid);
    if (buyer) {
      buyer.remainingBudget += last.price;
      const idx = buyer.squad.findIndex((p) => p.name === last.player.name && p.price === last.price);
      if (idx !== -1) buyer.squad.splice(idx, 1);
    }
  }

  lobby.soldLog.shift();
  lobby.queue.unshift(last.player);
  const needsAdvance = lobby.status === "finished" || !lobby.current;
  if (lobby.status === "finished") lobby.status = "auction";

  return { ok: true, lobby, undonePlayer: last.player, needsAdvance };
}

// --- Consigliere AI (Groq), disponibile in pausa -----------------------

function setAdvisorApiKey(code, pid, apiKey) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  if (pid !== lobby.hostPid) return { ok: false, error: "Solo l'host puo' impostare la chiave del consigliere AI." };

  const trimmed = (apiKey || "").trim();
  lobby.advisorApiKey = trimmed || null; // stringa vuota = disattiva il consigliere
  return { ok: true, lobby };
}

const MAX_ADVISOR_PLAYERS_PER_ROLE = 15;

// Prepara il contesto VERO per il consigliere AI: budget rimasto, rosa gia'
// fatta, e - soprattutto - i giocatori DAVVERO ancora disponibili in coda
// (non tutto il listone, solo quelli non ancora venduti), cosi' chi chiama
// questa funzione (server.js) puo' costruire un prompt che non lascia
// all'AI la possibilita' di inventare un nome che in realta' e' gia' stato
// venduto a qualcun altro o non fa parte affatto di questa asta.
function buildAdvisorContext(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  const asker = lobby.participants.get(pid);
  if (!asker) return { ok: false, error: "Non fai parte di questa lobby." };
  if (asker.isSpectator) return { ok: false, error: "Sei in modalita' spettatore, il consigliere e' per chi partecipa all'asta." };
  if (!lobby.advisorApiKey) return { ok: false, error: "Il consigliere AI non e' configurato per questa lobby." };
  if (!lobby.paused) return { ok: false, error: "Il consigliere AI e' disponibile solo mentre l'asta e' in pausa." };

  const remainingByRole = { P: [], D: [], C: [], A: [] };
  for (const player of lobby.queue) {
    const list = remainingByRole[player.role];
    if (list && list.length < MAX_ADVISOR_PLAYERS_PER_ROLE) list.push(player);
  }
  // Il piu' economico prima: per una domanda tipo "chi prendo con poco
  // budget" i primi risultati devono gia' essere quelli realistici.
  for (const role of Object.keys(remainingByRole)) {
    remainingByRole[role].sort((a, b) => a.price - b.price);
  }

  return {
    ok: true,
    context: {
      remainingBudget: asker.remainingBudget,
      squadCounts: squadCountsByRole(asker.squad),
      squad: asker.squad,
      enforceRoster: lobby.settings.enforceRoster,
      squadSlots: lobby.settings.squadSlots,
      remainingByRole,
      language: lobby.settings.language,
    },
  };
}

function hasAdvisor(lobby) {
  return !!lobby.advisorApiKey;
}

// --- Chat vocale (segnalazione WebRTC) ------------------------------------
//
// Queste due funzioni gestiscono SOLO chi risulta "in chiamata" in questo
// momento (il roster) - la parte che serve a ogni client per sapere con
// CHI deve provare a stabilire una connessione WebRTC diretta. Non
// toccano mai l'audio vero, che non passa mai dal server.
function joinVoice(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  const participant = lobby.participants.get(pid);
  if (!participant || !participant.connected) return { ok: false, error: "Non fai parte di questa lobby." };
  lobby.voicePids.add(pid);
  return { ok: true, lobby };
}

function leaveVoice(code, pid) {
  const lobby = getLobby(code);
  if (!lobby) return { ok: false, error: "Lobby non trovata." };
  lobby.voicePids.delete(pid);
  return { ok: true, lobby };
}

function voiceRoster(lobby) {
  return [...lobby.voicePids].map((pid) => ({ pid, name: lobby.participants.get(pid)?.name || "?" }));
}

// --- Listone pubblico -----------------------------------------------------
//
// Il listone (l'elenco di TUTTI i giocatori con quotazione) e' sempre
// visibile a chiunque sia nella lobby, spettatori compresi - non e' un
// dato riservato all'host, a differenza delle impostazioni. Arricchisce
// ogni giocatore del pool attivo (il listone integrato filtrato per
// campionato, o quello importato via CSV) con lo stato vero: venduto (a
// chi, per quanto), in asta ORA, o ancora disponibile - cosi' chi lo
// consulta vede la stessa cosa che vedrebbe su un vero foglio d'asta
// cartaceo, aggiornato in tempo reale.
function buildListone(lobby, allPlayers) {
  const pool = lobby.customPlayers || allPlayers.filter((p) => lobby.settings.leagues.includes(p.league));

  const soldMap = new Map(); // "nome|squadra" -> { buyerName, price }
  for (const participant of lobby.participants.values()) {
    for (const p of participant.squad) {
      soldMap.set(`${p.name}|${p.team}`, { buyerName: participant.name, price: p.price });
    }
  }
  const currentKey = lobby.current ? `${lobby.current.player.name}|${lobby.current.player.team}` : null;

  return pool.map((p) => {
    const key = `${p.name}|${p.team}`;
    const sale = soldMap.get(key);
    let status = "available";
    if (sale) status = "sold";
    else if (key === currentKey) status = "current";
    return {
      name: p.name,
      team: p.team,
      role: p.role,
      league: p.league,
      price: p.price,
      status,
      buyerName: sale ? sale.buyerName : null,
      soldPrice: sale ? sale.price : null,
    };
  });
}

function participantsSummary(lobby) {
  return [...lobby.participants.values()].map((p) => ({
    pid: p.pid,
    name: p.name,
    remainingBudget: p.remainingBudget,
    squadSize: p.squad.length,
    connected: p.connected,
    isHost: p.pid === lobby.hostPid,
    isSpectator: p.isSpectator,
  }));
}

function participantsAndSquads(lobby) {
  return [...lobby.participants.values()].map((p) => ({
    name: p.name,
    remainingBudget: p.remainingBudget,
    spent: p.budget - p.remainingBudget,
    squad: p.squad,
    isSpectator: p.isSpectator,
  }));
}

function squadCountsByRole(squad) {
  const counts = { P: 0, D: 0, C: 0, A: 0 };
  for (const player of squad) {
    if (counts[player.role] !== undefined) counts[player.role]++;
  }
  return counts;
}

// Vista della lobby sicura da mandare a UN client specifico (pid suo): mai
// il token altrui, mai il socketId di nessuno.
function serializeLobby(lobby, forPid) {
  const you = lobby.participants.get(forPid);
  return {
    code: lobby.code,
    status: lobby.status,
    settings: lobby.settings,
    isHost: forPid === lobby.hostPid,
    participants: participantsSummary(lobby),
    queueRemaining: lobby.queue.length,
    paused: lobby.paused,
    canUndo: lobby.soldLog.length > 0 && lobby.status !== "lobby",
    hasCustomPlayers: !!lobby.customPlayers,
    customPlayersCount: lobby.customPlayers ? lobby.customPlayers.length : 0,
    hasAdvisorKey: hasAdvisor(lobby),
    voiceRoster: voiceRoster(lobby),
    current: lobby.current
      ? {
          player: lobby.current.player,
          highestBid: lobby.current.highestBid,
          highestBidderPid: lobby.current.highestBidderPid,
          highestBidderName: lobby.current.highestBidderPid
            ? lobby.participants.get(lobby.current.highestBidderPid)?.name
            : null,
          deadline: lobby.current.deadline,
          segmentMs: lobby.current.segmentMs,
          minNextBid:
            lobby.current.highestBid === 0
              ? Math.max(1, lobby.settings.minIncrement)
              : lobby.current.highestBid + lobby.settings.minIncrement,
        }
      : null,
    soldLog: lobby.soldLog.slice(0, 15),
    you: you
      ? {
          pid: you.pid,
          token: you.token,
          remainingBudget: you.remainingBudget,
          squad: you.squad,
          isSpectator: you.isSpectator,
          squadCounts: squadCountsByRole(you.squad),
        }
      : null,
    results: lobby.status === "finished" ? participantsAndSquads(lobby) : null,
  };
}

module.exports = {
  DEFAULT_SETTINGS,
  createLobby,
  getLobby,
  deleteLobby,
  joinLobby,
  rejoinLobby,
  findPidBySocket,
  markDisconnected,
  updateSettings,
  startAuction,
  advanceQueue,
  resolveCurrentNomination,
  forceResolveCurrent,
  placeBid,
  pauseAuction,
  resumeAuction,
  undoLastSale,
  importPlayers,
  parseCsvPlayers,
  setAdvisorApiKey,
  buildAdvisorContext,
  buildListone,
  joinVoice,
  leaveVoice,
  serializeLobby,
};
