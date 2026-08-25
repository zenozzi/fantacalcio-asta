# Asta del Fantacalcio

App web per fare l'asta del fantacalcio in tempo reale con gli amici: si crea una
lobby con un codice, ognuno entra da telefono/PC, l'host imposta le regole e
avvia l'asta. I giocatori vengono proposti uno alla volta (nell'ordine scelto
dall'host), tutti possono rilanciare finche' scade il tempo, e a chi offre di
piu' viene scalato il budget.

## Cosa c'e' e cosa no (onesto)

- **C'e'**: lobby con codice univoco, impostazioni host (budget, rilancio
  minimo, ordine di chiamata, lingua IT/EN, Serie A e/o Champions League),
  asta vera in tempo reale, riconnessione automatica se qualcuno perde la
  connessione a meta' asta (il posto/budget/rosa restano suoi, non vanno
  persi), risultati finali con rosa di ognuno.
- **Tempo d'asta come un'asta vera dal vivo**: nessun limite di tempo per
  aprire le offerte su un giocatore (si aspetta finche' qualcuno non parte,
  come farebbe un vero banditore) — appena arriva un'offerta parte un
  conto alla rovescia per "ribattere" (l'host lo imposta, default 5s), che
  torna SEMPRE a una finestra piena ad ogni nuovo rilancio (non solo un
  "po' di piu'"), cosi' nessuno vince solo per un'offerta dell'ultimo
  istante. Se su un giocatore non offre davvero nessuno (es. tutti hanno
  gia' completato quel ruolo), l'host puo' forzare il passaggio al
  successivo con "Salta, nessuno offre" invece di restare bloccato.
- **Rispetto dei ruoli (facoltativo)**: se l'host attiva "Rispetta i ruoli in
  rosa" nelle impostazioni, nessuno puo' offrire su un ruolo che ha gia'
  completato (di default 3 portieri, 8 difensori, 8 centrocampisti, 6
  attaccanti — modificabile). Disattivato di default per restare semplice.
- **Spettatori**: chi entra in lobby puo' scegliere "entra solo per
  guardare" — vede tutto ma non puo' offrire, utile per chi vuole seguire
  l'asta senza parteciparvi.
- **Controlli host durante l'asta**: pausa/riprendi (congela DAVVERO il
  conto alla rovescia, non solo le nuove offerte — se erano gia' partiti
  3 secondi su 5 quando l'host mette in pausa, alla ripresa restano
  esattamente quei secondi, non ripartono da zero ne' scadono nel
  frattempo), "salta, nessuno offre" (vedi sopra), e "annulla ultima
  vendita" (rimedio per un clic sbagliato o un'offerta letta male a voce —
  rimborsa il budget e rimette il giocatore in coda).
- **Il tuo listone (import)**: nelle impostazioni della lobby, l'host puo'
  incollare un elenco proprio (nome,squadra,ruolo,quotazione — una riga per
  giocatore) al posto del listone di esempio incluso. Utile per usare i
  prezzi veri dell'anno in corso.
- **Listone (consultazione)**: bottone "📋 Listone" sempre visibile — in
  lobby e durante l'asta — per TUTTI (spettatori compresi, a differenza
  delle impostazioni): elenco completo dei giocatori del pool attivo con
  quotazione, filtrabile per ruolo e cercabile per nome/squadra, che
  segnala in tempo reale chi e' gia' stato venduto (a chi, per quanto) e
  chi e' in asta proprio ora — lo stesso a cui serviresti un foglio d'asta
  vero su carta.
- **Suoni ed effetti**: un breve suono ad ogni rilancio e alla vendita/al
  giocatore invenduto, un "tic" negli ultimi 5 secondi, coriandoli quando
  l'asta finisce — tutto generato al volo (Web Audio/CSS), nessun file
  audio da scaricare.
- **Salto automatico dei ruoli pieni**: con "Rispetta i ruoli in rosa"
  attivo, se OGNI partecipante (host compreso, a meno che non sia entrato
  come spettatore) ha gia' completato un ruolo, i giocatori rimasti di quel
  ruolo vengono saltati automaticamente invece di essere messi comunque
  all'asta senza che nessuno possa offrirci (restano visibili nello storico
  come "saltato, ruolo gia' pieno").
- **Impostazioni protette da password**: il pannello impostazioni (in tab:
  Generale/Ruoli/Listone/Consigliere AI) e' bloccato finche' non si inserisce
  username e password — vedi "Cambiare la password" sotto per come impostarla
  davvero invece di usare quella di sviluppo.
- **Consigliere AI (facoltativo)**: durante una pausa, chiunque partecipi
  (host compreso, spettatori esclusi) puo' chiedere consiglio a un'AI —
  "ho bisogno di un difensore economico, chi mi consigli?" — basata SOLO su
  dati veri della lobby (il tuo budget rimasto, la tua rosa, i giocatori
  ancora davvero disponibili in coda: non puo' inventare nomi gia' venduti
  o inesistenti). Usa [Groq](https://console.groq.com) (gratis, limiti
  generosi): l'host mette la propria chiave API nel tab "Consigliere AI"
  delle impostazioni. La chiave resta SOLO sul server, non viene mai
  spedita agli altri partecipanti (nemmeno all'host stesso una volta
  salvata) — se disattivato, il pannello del consigliere non compare affatto.
- **Chat vocale**: bottone "🎙️ Chat vocale" sempre visibile (in alto),
  attiva per tutta la durata — lobby e asta — non solo durante le pause.
  Tutti quelli nella lobby che l'attivano si sentono tra loro in tempo
  reale, come una vera chiamata di gruppo (WebRTC diretto tra i browser,
  il server fa solo da centralino per mettervi in contatto — l'audio vero
  non passa mai da li'). Un pallino si accende su chi sta parlando in quel
  momento. Limiti onesti, per restare senza infrastruttura a pagamento:
  serve HTTPS (funziona su Render; **non** funziona provando da telefono
  sulla stessa WiFi via `http://<ip-locale>:3000`, i browser bloccano il
  microfono fuori da un sito sicuro); su reti molto restrittive (alcune
  aziendali/hotel) la connessione diretta puo' non riuscire a stabilirsi,
  capita raro in condizioni normali; pensata per gruppi fino a una decina
  abbondante di persone (oltre, il "tutti con tutti" diretto diventerebbe
  pesante).
- **Dati dei giocatori**: dataset di esempio (210 giocatori reali di Serie A
  e di club europei di Champions League) dentro `data/players.json`. Ruoli
  verificati a mano da me, non da uno scraping automatico (vedi sezione
  dedicata sotto per il perche'). Le quotazioni di 32 giocatori di Serie A
  sono state aggiornate con prezzi VERI 2026/27 (presi da fantacalcio.it,
  con lo stesso controllo manuale sul nome); il resto (compresi TUTTI i
  giocatori di Champions League, che non hanno una quotazione fantacalcio
  ufficiale in quanto non fanno parte del gioco vero, essendo di squadre
  non di Serie A) resta una stima ragionevole, non un prezzo reale. Non e'
  il listone ufficiale completo e aggiornato di quest'anno, serve per
  giocare subito. Puoi modificarlo/espanderlo a mano (stesso formato del
  JSON: `name`, `team`, `role` P/D/C/A, `league`, `price`), oppure — piu'
  comodo — usare "Il tuo listone" nelle impostazioni della lobby per
  incollare un elenco vero senza toccare codice.
- **"Piu' forti/meno forti"** come ordine di chiamata usa la stessa
  `price` di "piu'/meno costosi": non c'e' nel dataset un dato di forza
  separato dalla quotazione.

## Come si avvia in locale

Serve [Node.js](https://nodejs.org) (18 o piu' recente) installato.

```
npm install
npm start
```

Poi apri `http://localhost:3000` nel browser. Chi e' sulla stessa rete
WiFi puo' entrare andando su `http://<il-tuo-ip-locale>:3000` (l'IP lo trovi
con `ipconfig`, cerca "Indirizzo IPv4").

## Come si mette online per far entrare amici da fuori casa

Il modo piu' semplice e gratuito e' [Render](https://render.com):

1. Crea un account Render (gratuito) e collega il tuo account GitHub.
2. Metti questa cartella in un repository GitHub (anche privato va bene).
3. Su Render: "New +" -> "Web Service" -> scegli il repository. Render trova
   gia' da solo `render.yaml` incluso in questa cartella e configura tutto
   automaticamente (comando di build/avvio, piano gratuito).
4. Dopo qualche minuto di deploy avrai un indirizzo tipo
   `https://fantacalcio-asta.onrender.com` da mandare agli amici.

Nota sul piano gratuito di Render: il servizio "si addormenta" dopo un po'
di inattivita' e il primo che apre il link dopo una pausa lunga aspetta
qualche decina di secondi mentre si risveglia — normale, non e' un errore.

## Cambiare la password delle impostazioni

In locale, se non imposti nulla, username/password sono `zenozzi`/`zenofanta`
(comodo per provare subito). **Prima di usarla online con altri**, meglio
cambiarla: su Render, apri il tuo servizio -> "Environment" -> aggiungi due
variabili:

```
HOST_USERNAME = il-tuo-username
HOST_PASSWORD = la-tua-password
```

Salva e Render fa da solo un nuovo deploy con le nuove credenziali. Cosi' la
password vera non resta scritta nel codice/su GitHub, nemmeno se il
repository fosse pubblico.

## Come si testa che funzioni davvero (prima di usarla con gli amici)

```
npm test
```

Prima di tutto controlla che i file dentro `public/` (caricati tutti nella
STESSA pagina come script separati) non dichiarino per sbaglio la stessa
variabile di primo livello in due file diversi — nel browser vero questo
manda in errore silenzioso il secondo script e rompe tutto quello che
c'era dentro, senza che `node -c` (che controlla un file alla volta) se ne
accorga mai. Bug reale gia' capitato una volta (`audioCtx` dichiarato sia
in `sounds.js` che nel nuovo `voice.js`, che ha rotto tutta la chat vocale
in silenzio) — questo controllo esiste apposta per non farlo ripetere.

Poi fa partire un server di prova sei volte, simula piu' partecipanti con
socket.io, e controlla che tutto funzioni davvero (non solo che il codice
non abbia errori di sintassi): creazione lobby, impostazioni protette da
password, tempo illimitato per aprire le offerte + conto alla rovescia per
ribattere che torna sempre pieno, "salta, nessuno offre", vendita del
giocatore, riconnessione a meta' asta, rispetto dei ruoli (compreso il
salto automatico quando un ruolo e' pieno per tutti), spettatori,
pausa/ripresa (che congela DAVVERO un conto alla rovescia gia' partito),
annulla ultima vendita, import del listone via CSV, il listone pubblico
(consultabile da chiunque, stato venduto/in asta/disponibile aggiornato),
il consigliere AI (il rifiuto quando non e' configurato/l'asta non e' in
pausa/chi chiede e' uno spettatore, e che una chiamata vera a Groq con una
chiave sbagliata fallisca in modo pulito senza far cadere il server — la
risposta VERA con una chiave giusta va provata a mano, un test automatico
non puo' avere una chiave reale), e la segnalazione della chat vocale (chi
risulta in chiamata, l'inoltro dei messaggi WebRTC al pid giusto con il
mittente vero non falsificabile, l'isolamento tra lobby diverse, la
pulizia automatica alla disconnessione — il vero audio tra due browser non
e' testabile qui, serve un browser vero con un microfono, va provato a
mano).

## Dati reali dei giocatori (come sono stati aggiornati, onestamente)

Ho provato a prendere quotazioni vere e aggiornate da Gazzetta dello
Sport, ma il sito e' completamente bloccato per i miei strumenti (anche
la sua homepage, non solo la pagina delle quotazioni). Ho usato un sito
equivalente (fantacalcio.it), che HA prezzi veri 2026/27 — ma l'estrazione
automatica del RUOLO si e' rivelata inaffidabile (es. ho ottenuto Meret e
De Gea, due portieri veri e noti, classificati come attaccanti/
centrocampisti a seconda della richiesta). Dato che il rispetto dei ruoli
e' una funzionalita' vera dell'app, NON ho sostituito i ruoli con quelli
estratti in automatico: sono rimasti quelli che avevo gia' verificato a
mano quando ho creato il dataset la prima volta. Ho invece aggiornato SOLO
i prezzi, e solo per i giocatori il cui nome corrispondeva chiaramente a
uno gia' presente nel dataset (32 su 140 di Serie A) — gli altri restano
stime ragionevoli, non prezzi ufficiali. E' un compromesso deliberato:
zero rischio di rompere il rispetto dei ruoli, prezzi reali dove sicuri,
stime dichiarate dove non lo sono. Il modo affidabile al 100% per un
listone completo e aggiornato resta comunque "Il tuo listone" sopra: vai
tu stesso sul sito che preferisci, copia l'elenco, incollalo nell'app.
