"use strict";

// Controllo statico, non un test end-to-end: i file dentro public/ sono
// script classici (non moduli) caricati tutti nella STESSA pagina, quindi
// condividono un solo scope globale - due file diversi che dichiarano un
// "let"/"const" di primo livello con lo stesso nome fanno fallire il
// caricamento del secondo script con un SyntaxError nel browser vero
// (bug reale gia' successo una volta: "audioCtx" dichiarato sia in
// sounds.js che in voice.js, che ha fatto fallire in silenzio TUTTA la
// chat vocale - nessun test automatico basato su Node l'aveva preso,
// perche' ogni singolo file e' sintatticamente valido da solo). `node -c`
// non lo vede perche' controlla un file alla volta: questo controllo
// guarda tutti i file insieme, come li vede davvero il browser.

const fs = require("fs");
const path = require("path");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const files = fs.readdirSync(PUBLIC_DIR).filter((f) => f.endsWith(".js"));

const DECL_RE = /^(?:let|const|class|function)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;

const declaredBy = new Map(); // identifier -> file che l'ha dichiarato per primo
let collisions = 0;

for (const file of files) {
  const content = fs.readFileSync(path.join(PUBLIC_DIR, file), "utf-8");
  let match;
  while ((match = DECL_RE.exec(content))) {
    const name = match[1];
    if (declaredBy.has(name)) {
      console.error(`[collisions] FAIL: "${name}" dichiarato sia in ${declaredBy.get(name)} che in ${file} - nel browser vero questo rompe il caricamento del secondo script.`);
      collisions++;
    } else {
      declaredBy.set(name, file);
    }
  }
}

if (collisions === 0) {
  console.log(`[collisions] ok - nessuna collisione tra le dichiarazioni di primo livello dei ${files.length} script in public/`);
  process.exit(0);
} else {
  process.exitCode = 1;
}
