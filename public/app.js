"use strict";

const SESSION_KEY = "fantacalcio-asta:session";
const socket = io();

const el = (id) => document.getElementById(id);
const screens = {
  landing: el("screen-landing"),
  lobby: el("screen-lobby"),
  auction: el("screen-auction"),
  results: el("screen-results"),
};

let lastState = null;
let tickHandle = null;
let lastSeenBid = null;
let lastSeenPlayerName = null;
let lastTickSecond = null;
let confettiShownForCode = null;
let settingsUnlocked = false;
let listoneData = [];
let listoneRoleFilter = "all";
const ROLE_ORDER = ["P", "D", "C", "A"];
const ROLE_COLOR_VAR = { P: "--role-p", D: "--role-d", C: "--role-c", A: "--role-a" };

function roleBadgeHtml(role) {
  return `<span class="role-badge" style="--badge-color:var(${ROLE_COLOR_VAR[role]})">${role}</span>`;
}
function roleDotStyle(role) {
  return `--dot-color:var(${ROLE_COLOR_VAR[role]})`;
}

// Un colore stabile per ogni squadra, calcolato dal nome invece che da un
// elenco di loghi/colori ufficiali da mantenere aggiornato (soprattutto
// utile per il listone importato via CSV, dove le squadre non sono note
// in anticipo): stesso nome -> sempre la stessa tonalita', diversa da
// squadra a squadra, senza bisogno di alcuna risorsa esterna.
function teamAccentStyle(team) {
  let hash = 0;
  for (let i = 0; i < team.length; i++) hash = (hash * 31 + team.charCodeAt(i)) >>> 0;
  const hue = hash % 360;
  return `--team-accent:hsl(${hue}, 70%, 55%)`;
}

function showScreen(name) {
  Object.values(screens).forEach((s) => s.classList.remove("active"));
  screens[name].classList.add("active");
}

function saveSession(code, pid, token, name) {
  localStorage.setItem(SESSION_KEY, JSON.stringify({ code, pid, token, name }));
}
function clearSession() {
  localStorage.removeItem(SESSION_KEY);
}
function loadSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ setup

document.querySelectorAll(".lang-btn").forEach((btn) => {
  btn.addEventListener("click", () => setLang(btn.dataset.lang));
});

el("btnVoiceToggle").addEventListener("click", async () => {
  const btn = el("btnVoiceToggle");
  if (Voice.isActive()) {
    Voice.disable();
    btn.classList.remove("active");
    btn.textContent = t("voiceJoinBtn");
    el("voicePanel").hidden = true;
    return;
  }
  btn.disabled = true;
  btn.textContent = t("voiceConnecting");
  const res = await Voice.enable();
  btn.disabled = false;
  if (!res.ok) {
    btn.textContent = t("voiceJoinBtn");
    el("voiceError").textContent = res.error;
    return;
  }
  el("voiceError").textContent = "";
  btn.classList.add("active");
  btn.textContent = t("voiceLeaveBtn");
  el("voicePanel").hidden = false;
  if (lastState) Voice.sync(lastState.voiceRoster || [], lastState.you?.pid);
});

el("btnVoiceMute").addEventListener("click", () => {
  const isMuted = Voice.toggleMute();
  el("btnVoiceMute").classList.toggle("muted", isMuted);
  el("btnVoiceMute").textContent = isMuted ? t("unmuteBtn") : t("muteBtn");
});

el("btnCreate").addEventListener("click", () => {
  const hostName = el("createName").value.trim();
  if (!hostName) return (el("landingError").textContent = t("errNeedName"));
  socket.emit("lobby:create", { hostName }, (res) => {
    if (!res.ok) return (el("landingError").textContent = res.error);
    el("landingError").textContent = "";
    saveSession(res.state.code, res.state.you.pid, res.state.you.token, hostName);
    onState(res.state);
  });
});

el("btnJoin").addEventListener("click", () => {
  const code = el("joinCode").value.trim().toUpperCase();
  const name = el("joinName").value.trim();
  const isSpectator = el("joinSpectator").checked;
  if (!name) return (el("landingError").textContent = t("errNeedName"));
  if (!code) return (el("landingError").textContent = t("errNeedCode"));
  socket.emit("lobby:join", { code, name, isSpectator }, (res) => {
    if (!res.ok) return (el("landingError").textContent = res.error);
    el("landingError").textContent = "";
    saveSession(res.state.code, res.state.you.pid, res.state.you.token, name);
    onState(res.state);
  });
});

el("btnCopyCode").addEventListener("click", () => {
  navigator.clipboard?.writeText(lastState?.code || "").then(() => {
    el("btnCopyCode").textContent = t("copyCodeDone");
    setTimeout(() => (el("btnCopyCode").textContent = t("copyCode")), 1500);
  });
});

function openListone() {
  // Apre il modale SUBITO con uno stato di caricamento, invece di
  // aspettare la risposta del server a schermo fermo: su una connessione
  // lenta (es. dati mobili durante l'asta) altrimenti sembrerebbe che il
  // bottone non abbia fatto nulla per un istante.
  el("listoneModal").hidden = false;
  el("listoneSearch").value = "";
  el("listoneList").innerHTML = `<div class="listone-empty">${t("loading")}</div>`;
  el("listoneCount").textContent = "";
  el("listoneSearch").focus();
  socket.emit("lobby:getListone", {}, (res) => {
    if (!res.ok) {
      el("listoneList").innerHTML = `<div class="listone-empty">${res.error || t("errGeneric")}</div>`;
      return;
    }
    listoneData = res.players;
    renderListone();
  });
}
function closeListone() {
  el("listoneModal").hidden = true;
}
el("btnOpenListoneLobby").addEventListener("click", openListone);
el("btnOpenListoneAuction").addEventListener("click", openListone);
el("btnCloseListone").addEventListener("click", closeListone);
el("listoneModal").addEventListener("click", (e) => {
  if (e.target === el("listoneModal")) closeListone();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !el("listoneModal").hidden) closeListone();
});
el("listoneSearch").addEventListener("input", renderListone);
document.querySelectorAll(".role-filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".role-filter-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    listoneRoleFilter = btn.dataset.role;
    renderListone();
  });
});

function renderListone() {
  const query = el("listoneSearch").value.trim().toLowerCase();
  const filtered = listoneData.filter((p) => {
    if (listoneRoleFilter !== "all" && p.role !== listoneRoleFilter) return false;
    if (query && !p.name.toLowerCase().includes(query) && !p.team.toLowerCase().includes(query)) return false;
    return true;
  });
  // Ordine: prima chi e' ancora disponibile (piu' utile durante l'asta),
  // poi per prezzo decrescente dentro ogni gruppo.
  filtered.sort((a, b) => {
    const rank = (p) => (p.status === "current" ? 0 : p.status === "available" ? 1 : 2);
    return rank(a) - rank(b) || b.price - a.price;
  });

  el("listoneCount").textContent = `${filtered.length} / ${listoneData.length}`;

  if (filtered.length === 0) {
    el("listoneList").innerHTML = `<div class="listone-empty">${t("listoneEmpty")}</div>`;
    return;
  }
  el("listoneList").innerHTML = filtered
    .map((p) => {
      const statusText =
        p.status === "sold" ? `${t("sold")} ${escapeHtml(p.buyerName)} (${p.soldPrice})` : p.status === "current" ? t("listoneCurrent") : "";
      return `<div class="listone-row ${p.status}" style="${teamAccentStyle(p.team)}">
        ${roleBadgeHtml(p.role)}
        <span class="lr-name">${escapeHtml(p.name)}</span>
        <span class="lr-team">${escapeHtml(p.team)}</span>
        <span class="lr-price">${p.price}</span>
        <span class="lr-status">${statusText}</span>
      </div>`;
    })
    .join("");
}

el("btnHostAuth").addEventListener("click", () => {
  const username = el("hostAuthUser").value.trim();
  const password = el("hostAuthPass").value;
  socket.emit("host:authenticateSettings", { username, password }, (res) => {
    if (!res.ok) {
      el("hostAuthError").textContent = res.error;
      return;
    }
    el("hostAuthError").textContent = "";
    el("hostAuthPass").value = "";
    settingsUnlocked = true;
    if (lastState) renderLobby(lastState);
  });
});

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const target = btn.dataset.tab;
    document.querySelectorAll(".tab-panel").forEach((panel) => {
      panel.hidden = panel.dataset.panel !== target;
    });
  });
});

document.querySelectorAll(".league-check").forEach((cb) => {
  cb.addEventListener("change", () => saveSettingsFromForm(false));
});
["settingBudget", "settingSeconds", "settingIncrement", "settingOrder", "settingLanguage"].forEach((id) => {
  el(id).addEventListener("change", () => {});
});
el("btnSaveSettings").addEventListener("click", () => saveSettingsFromForm(true));
el("settingEnforceRoster").addEventListener("change", () => {
  el("squadSlotsBlock").classList.toggle("enabled", el("settingEnforceRoster").checked);
  saveSettingsFromForm(false);
});
["slotP", "slotD", "slotC", "slotA"].forEach((id) => {
  el(id).addEventListener("change", () => saveSettingsFromForm(false));
});

function saveSettingsFromForm(showConfirmation) {
  const leagues = [...document.querySelectorAll(".league-check:checked")].map((cb) => cb.value);
  const settings = {
    leagues: leagues.length ? leagues : ["Serie A"],
    budget: Number(el("settingBudget").value),
    rebidSeconds: Number(el("settingSeconds").value),
    minIncrement: Number(el("settingIncrement").value),
    order: el("settingOrder").value,
    language: el("settingLanguage").value,
    enforceRoster: el("settingEnforceRoster").checked,
    squadSlots: {
      P: Number(el("slotP").value),
      D: Number(el("slotD").value),
      C: Number(el("slotC").value),
      A: Number(el("slotA").value),
    },
  };
  socket.emit("lobby:updateSettings", settings, (res) => {
    if (!res.ok) return (el("lobbyError").textContent = res.error);
    el("lobbyError").textContent = "";
    if (showConfirmation) showToast(t("settingsSaved"), "sold", 2000);
  });
}

el("btnStartAuction").addEventListener("click", () => {
  socket.emit("lobby:start", {}, (res) => {
    if (!res.ok) el("lobbyError").textContent = res.error;
  });
});

el("btnImportCsv").addEventListener("click", () => {
  const csvText = el("importCsv").value;
  socket.emit("lobby:importPlayers", { csvText }, (res) => {
    if (!res.ok) {
      el("importStatus").textContent = res.error + (res.errors?.length ? " " + res.errors.slice(0, 3).join(" ") : "");
      el("importStatus").style.color = "#e5484d";
      return;
    }
    el("importStatus").style.color = "";
    el("importStatus").textContent = `${res.count} ${t("importSuccess")}` + (res.errors?.length ? ` (${res.errors.length} righe scartate)` : "");
  });
});
el("btnClearCsv").addEventListener("click", () => {
  el("importCsv").value = "";
  socket.emit("lobby:importPlayers", { csvText: "" }, (res) => {
    if (res.ok) el("importStatus").textContent = t("importCleared");
  });
});

el("btnSaveAdvisorKey").addEventListener("click", () => {
  const apiKey = el("advisorKeyInput").value.trim();
  if (!apiKey) return;
  socket.emit("lobby:setAdvisorKey", { apiKey }, (res) => {
    if (!res.ok) return (el("advisorKeyStatus").textContent = res.error);
    el("advisorKeyInput").value = "";
    el("advisorKeyStatus").textContent = t("advisorKeySet");
  });
});
el("btnClearAdvisorKey").addEventListener("click", () => {
  socket.emit("lobby:setAdvisorKey", { apiKey: "" }, (res) => {
    if (!res.ok) return (el("advisorKeyStatus").textContent = res.error);
    el("advisorKeyInput").value = "";
    el("advisorKeyStatus").textContent = t("advisorKeyCleared");
  });
});

el("btnAskAdvisor").addEventListener("click", () => {
  const question = el("advisorQuestion").value.trim();
  if (!question) return;
  const btn = el("btnAskAdvisor");
  btn.disabled = true;
  el("advisorError").textContent = "";
  el("advisorAnswer").hidden = true;
  el("advisorAnswer").textContent = t("advisorThinking");
  el("advisorAnswer").hidden = false;
  socket.emit("advisor:ask", { question }, (res) => {
    btn.disabled = false;
    if (!res.ok) {
      el("advisorAnswer").hidden = true;
      el("advisorError").textContent = res.error;
      return;
    }
    el("advisorAnswer").textContent = res.answer;
  });
});

el("btnPause").addEventListener("click", () => socket.emit("auction:pause", {}, (res) => {
  if (!res.ok) el("auctionError").textContent = res.error;
}));
el("btnResume").addEventListener("click", () => socket.emit("auction:resume", {}, (res) => {
  if (!res.ok) el("auctionError").textContent = res.error;
}));
el("btnUndo").addEventListener("click", () => socket.emit("auction:undo", {}, (res) => {
  if (!res.ok) el("auctionError").textContent = res.error;
}));
el("btnSkip").addEventListener("click", () => socket.emit("auction:skip", {}, (res) => {
  if (!res.ok) el("auctionError").textContent = res.error;
}));

document.querySelectorAll(".bid-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const add = Number(btn.dataset.add);
    const floor = lastState?.current?.minNextBid ?? 1;
    placeBid(Math.max(floor, (lastState?.current?.highestBid || 0) + add));
  });
});
el("btnBid").addEventListener("click", () => {
  const val = Number(el("customBid").value);
  if (val) placeBid(val);
});

function placeBid(amount) {
  socket.emit("auction:bid", { amount }, (res) => {
    el("auctionError").textContent = res.ok ? "" : res.error;
  });
}

// ------------------------------------------------------------------ socket events

socket.on("connect", () => {
  const session = loadSession();
  if (session?.code && session?.pid && session?.token) {
    socket.emit("lobby:rejoin", session, (res) => {
      if (res.ok) return onState(res.state);
      clearSession();
    });
  }
});

socket.on("lobby:state", (state) => onState(state));

socket.on("auction:result", (result) => {
  flashResult(result);
});

socket.on("auction:finished", () => {
  // lo stato "finished" arriva comunque via lobby:state subito dopo
});

socket.on("lobby:closed", ({ reason }) => {
  clearSession();
  alert(reason || t("lobbyClosed"));
  location.reload();
});

// ------------------------------------------------------------------ rendering

function onState(state) {
  lastState = state;
  setLang(state.settings.language);
  el("langSwitch").hidden = false;
  el("btnVoiceToggle").hidden = false;

  if (window.Voice) Voice.sync(state.voiceRoster || [], state.you?.pid);

  if (state.status === "lobby") renderLobby(state);
  else if (state.status === "auction") renderAuction(state);
  else if (state.status === "finished") renderResults(state);
}

function renderLobby(state) {
  showScreen("lobby");
  el("lobbyCodeDisplay").textContent = state.code;

  el("participantsList").innerHTML = state.participants
    .map(
      (p) => `<li><span>${escapeHtml(p.name)}${p.isHost ? ` <span class="tag">${t("host")}</span>` : ""}${p.isSpectator ? ` <span class="tag" style="background:var(--muted)">${t("spectatorTag")}</span>` : ""}</span>
        <span class="${p.connected ? "" : "offline"}">${p.connected ? "" : t("disconnected")}</span></li>`
    )
    .join("");

  el("settingsCard").hidden = !state.isHost;
  el("settingsReadonly").hidden = state.isHost;
  el("btnStartAuction").hidden = !state.isHost;
  el("lobbyHint").hidden = state.isHost;

  el("leaguesBlock").hidden = state.hasCustomPlayers;

  if (state.isHost) {
    el("settingsLoginGate").hidden = settingsUnlocked;
    el("settingsTabsWrap").hidden = !settingsUnlocked;

    if (settingsUnlocked) {
      document.querySelectorAll(".league-check").forEach((cb) => {
        cb.checked = state.settings.leagues.includes(cb.value);
      });
      el("settingBudget").value = state.settings.budget;
      el("settingSeconds").value = state.settings.rebidSeconds;
      el("settingIncrement").value = state.settings.minIncrement;
      el("settingOrder").value = state.settings.order;
      el("settingLanguage").value = state.settings.language;
      el("settingEnforceRoster").checked = state.settings.enforceRoster;
      el("squadSlotsBlock").classList.toggle("enabled", state.settings.enforceRoster);
      el("slotP").value = state.settings.squadSlots.P;
      el("slotD").value = state.settings.squadSlots.D;
      el("slotC").value = state.settings.squadSlots.C;
      el("slotA").value = state.settings.squadSlots.A;
      if (state.hasCustomPlayers && !document.activeElement?.matches("#importCsv")) {
        el("importStatus").textContent = `${state.customPlayersCount} ${t("importSuccess")} — ${t("customPoolNote")}`;
      }
      if (!document.activeElement?.matches("#advisorKeyInput")) {
        el("advisorKeyStatus").textContent = state.hasAdvisorKey ? t("advisorKeySet") : "";
      }
    }
  } else {
    el("settingsSummary").innerHTML = `
      <p>${state.hasCustomPlayers ? t("customPoolNote") + ` (${state.customPlayersCount})` : `${t("leagues")}: ${state.settings.leagues.join(", ")}`}</p>
      <p>${t("budget")}: ${state.settings.budget}</p>
      <p>${t("rebidSeconds")}: ${state.settings.rebidSeconds}s</p>
      <p>${t("order")}: ${t("order" + orderKeySuffix(state.settings.order))}</p>
      ${state.settings.enforceRoster ? `<p>${t("enforceRoster")}: P ${state.settings.squadSlots.P} · D ${state.settings.squadSlots.D} · C ${state.settings.squadSlots.C} · A ${state.settings.squadSlots.A}</p>` : ""}
    `;
  }
}

function orderKeySuffix(order) {
  return { expensive_first: "Expensive", cheap_first: "Cheap", strong_first: "Strong", weak_first: "Weak", random: "Random" }[order] || "Expensive";
}

function renderAuction(state) {
  showScreen("auction");
  stopTick();
  confettiShownForCode = null; // se dopo un annulla si torna in asta, i coriandoli devono poter ripartire alla prossima fine vera

  el("auctionParticipants").innerHTML = state.participants
    .map(
      (p) => `<li><span>${escapeHtml(p.name)}${p.isHost ? ` <span class="tag">${t("host")}</span>` : ""}</span>
        <span>${p.isSpectator ? t("spectatorTag") : p.remainingBudget}</span></li>`
    )
    .join("");

  el("hostControls").hidden = !state.isHost;
  if (state.isHost) {
    el("btnPause").hidden = state.paused;
    el("btnResume").hidden = !state.paused;
    el("btnUndo").disabled = !state.canUndo;
  }
  el("pausedBanner").hidden = !state.paused;

  const showAdvisor = state.paused && state.hasAdvisorKey && state.you && !state.you.isSpectator;
  el("advisorPanel").hidden = !showAdvisor;
  if (!state.paused) {
    el("advisorAnswer").hidden = true;
    el("advisorError").textContent = "";
  }

  const canBid = !state.you?.isSpectator && !state.paused;
  el("btnBid").disabled = !canBid;
  document.querySelectorAll(".bid-btn").forEach((btn) => (btn.disabled = !canBid));
  el("customBid").disabled = !canBid;

  const squadProgress = el("squadProgress");
  if (state.settings.enforceRoster && state.you && !state.you.isSpectator) {
    squadProgress.hidden = false;
    squadProgress.innerHTML = ROLE_ORDER.map((role) => {
      const owned = state.you.squadCounts[role];
      const slot = state.settings.squadSlots[role];
      const full = slot > 0 && owned >= slot;
      return `<span class="role-pill${full ? " full" : ""}" style="${roleDotStyle(role)}">${t("role" + role)}: ${owned}/${slot}</span>`;
    }).join("");
  } else {
    squadProgress.hidden = true;
  }

  el("soldLog").innerHTML = state.soldLog
    .map((entry) => {
      const badge = roleBadgeHtml(entry.player.role);
      if (entry.sold) return `<li>${badge} ${escapeHtml(entry.player.name)} — <span class="buyer">${escapeHtml(entry.buyerName)}</span> ${t("for")} ${entry.price}</li>`;
      if (entry.skipped) return `<li class="unsold">${badge} ${escapeHtml(entry.player.name)} — ${t("skippedRoleFull")}</li>`;
      return `<li class="unsold">${badge} ${escapeHtml(entry.player.name)} — ${t("unsold")}</li>`;
    })
    .join("");

  el("yourBudget").textContent = state.you?.remainingBudget ?? "-";

  if (!state.current) return;
  const p = state.current.player;
  el("playerLeague").textContent = p.league;
  el("playerName").textContent = p.name;
  el("playerTeam").textContent = p.team;
  el("playerRole").innerHTML = `${roleBadgeHtml(p.role)} ${t("role" + p.role)}`;
  el("playerBasePrice").textContent = p.price;
  el("playerCard").setAttribute("style", teamAccentStyle(p.team));

  if (p.name !== lastSeenPlayerName) {
    lastSeenPlayerName = p.name;
    lastTickSecond = null;
    const card = el("playerCard");
    card.classList.remove("enter");
    void card.offsetWidth; // forza il reflow: senza, togliere/rimettere la classe nello stesso tick non ri-fa partire la CSS animation
    card.classList.add("enter");
  }

  el("highestBidAmount").textContent = state.current.highestBid;
  if (state.current.highestBid !== lastSeenBid) {
    if (lastSeenBid !== null && state.current.highestBid > 0) {
      Sounds.bid();
      const amountEl = el("highestBidAmount");
      amountEl.classList.remove("pulse");
      void amountEl.offsetWidth;
      amountEl.classList.add("pulse");
    }
    lastSeenBid = state.current.highestBid;
  }
  el("highestBidderWrap").style.visibility = state.current.highestBidderName ? "visible" : "hidden";
  el("highestBidderName").textContent = state.current.highestBidderName || "";

  el("customBid").min = state.current.minNextBid;
  el("customBid").placeholder = state.current.minNextBid;
  document.querySelectorAll(".bid-btn").forEach((btn) => {
    const add = Number(btn.dataset.add);
    btn.textContent = `+${add}`;
  });

  el("auctionError").textContent = "";

  // deadline e' null finche' nessuno ha ancora offerto su questo
  // giocatore: tempo illimitato per l'apertura, niente barra/countdown da
  // mostrare (mostrarne uno fermo a un numero fisso sembrerebbe un bug).
  // Appena arriva la prima offerta (o qualunque rilancio dopo), deadline
  // torna a essere un vero istante futuro e la barra riparte piena da
  // capo ogni volta (segmentMs e' sempre la stessa durata, settings.rebidSeconds).
  if (state.current.deadline === null) {
    stopTick();
    el("timerWaiting").hidden = false;
    el("timerRunning").hidden = true;
  } else {
    el("timerWaiting").hidden = true;
    el("timerRunning").hidden = false;
    startTick(state.current.deadline, state.current.segmentMs);
  }
}

function startTick(deadline, totalMs) {
  const fill = el("timerFill");
  const secondsEl = el("timerSeconds");
  function tick() {
    const msLeft = Math.max(0, deadline - Date.now());
    const secLeft = Math.ceil(msLeft / 1000);
    secondsEl.textContent = secLeft;
    const pct = Math.max(0, Math.min(100, (msLeft / totalMs) * 100));
    fill.style.width = pct + "%";
    fill.classList.toggle("warn", secLeft <= 10 && secLeft > 5);
    fill.classList.toggle("danger", secLeft <= 5);
    // Un "tic" sonoro per ogni secondo intero negli ultimi 5, non ad ogni
    // frame (altrimenti sarebbero decine di beep al secondo): confrontare
    // con l'ultimo secondo gia' segnalato e' quello che lo limita a uno
    // solo per ogni cambio di secondo.
    if (secLeft <= 5 && secLeft > 0 && secLeft !== lastTickSecond && !lastState?.paused) {
      lastTickSecond = secLeft;
      Sounds.tick();
    }
    if (msLeft > 0) tickHandle = requestAnimationFrame(tick);
  }
  tick();
}
function stopTick() {
  if (tickHandle) cancelAnimationFrame(tickHandle);
  tickHandle = null;
}

// Toast generico riusabile (la vendita/il "non venduto" era l'unico caso
// finora, ma lo stesso meccanismo serve bene anche per conferme rapide
// come "impostazioni salvate" - un impulso che si vede e scompare, invece
// di un messaggio permanente che poi resta li' stantio).
function showToast(message, kind, durationMs = 3500) {
  const toast = el("saleToast");
  toast.textContent = message;
  toast.className = "sale-toast show " + (kind || "");
  clearTimeout(showToast._hideTimer);
  showToast._hideTimer = setTimeout(() => toast.classList.remove("show"), durationMs);
}

function flashResult(result) {
  Sounds[result.sold ? "sold" : "unsold"]();
  const message = result.sold
    ? `${result.player.name}: ${t("sold")} ${result.buyerName} ${t("for")} ${result.price}`
    : `${result.player.name}: ${t("unsold")}`;
  showToast(message, result.sold ? "sold" : "unsold");
}

function renderResults(state) {
  showScreen("results");
  stopTick();
  if (confettiShownForCode !== state.code) {
    confettiShownForCode = state.code;
    launchConfetti();
  }
  const results = state.results || [];
  // "Rosa piu' pesante": chi ha speso di piu' in totale, come proxy
  // semplice (e discutibile quanto si vuole, ma e' un gioco) di chi si e'
  // costruito la squadra piu' competitiva - solo un tocco di festa in
  // piu' sulla schermata finale, non una classifica seria con vincitori
  // e perdenti veri (il gioco vero si gioca poi, questa e' solo l'asta).
  const topSpender = results.reduce((max, r) => (r.spent > (max?.spent ?? 0) ? r : max), null);

  el("resultsGrid").innerHTML = results
    .map((r) => {
      const byRole = {};
      for (const player of r.squad) {
        (byRole[player.role] ||= []).push(player);
      }
      const squadHtml = ROLE_ORDER.filter((role) => byRole[role])
        .map(
          (role) => `<li class="role-heading">${t("role" + role)}</li>` +
            byRole[role]
              .map((p) => `<li><span>${roleBadgeHtml(role)} ${escapeHtml(p.name)}</span> <span class="price">${p.price}</span></li>`)
              .join("")
        )
        .join("");
      const isTop = topSpender && r === topSpender && topSpender.spent > 0;
      return `<div class="result-card${isTop ? " top-spender" : ""}">
        <h4>${isTop ? "👑 " : ""}${escapeHtml(r.name)}</h4>
        <div class="spent">${t("spent")}: ${r.spent} · ${t("remaining")}: ${r.remainingBudget}</div>
        <ul>${squadHtml || `<li>${t("nobody")}</li>`}</ul>
      </div>`;
    })
    .join("");
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const CONFETTI_COLORS = ["#3ddc84", "#f5a524", "#e5484d", "#5b8def", "#e8e9ec"];

// Coriandoli semplici in puro CSS/JS, senza librerie esterne: un pugno di
// div posizionati in modo assoluto, ognuno con un ritardo/durata/colore
// casuale, che cadono con la keyframe "confettiFall" (vedi styles.css) e
// si tolgono da soli dal DOM alla fine della loro animazione (niente nodi
// che restano in giro per sempre).
function launchConfetti() {
  const count = 60;
  for (let i = 0; i < count; i++) {
    const piece = document.createElement("div");
    piece.className = "confetti-piece";
    piece.style.left = Math.random() * 100 + "vw";
    piece.style.background = CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)];
    piece.style.animationDuration = 2.2 + Math.random() * 1.6 + "s";
    piece.style.animationDelay = Math.random() * 0.6 + "s";
    piece.style.transform = `rotate(${Math.random() * 360}deg)`;
    document.body.appendChild(piece);
    piece.addEventListener("animationend", () => piece.remove());
  }
}

applyStaticTranslations();
showScreen("landing");
