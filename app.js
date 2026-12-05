"use strict";
/* Censimento MAINSIM — app di campo.
   Dati di partenza: file JSON creato da tools/crea_dati.py (export ASSET MAINSIM), importato sul telefono.
   Tutto resta sul dispositivo (IndexedDB). Le modifiche si esportano in un file JSON da cui si prepara l'import MAINSIM. */

const APP_VERSIONE = { numero: 42, data: "05/12/2026" }; // impostata da tools/versione.py
const STATI = ["In servizio", "Non in servizio", "Fuori servizio", "Dismesso"];
const CLASSI_ASSET = ["Attrezzatura", "Macchinario", "Strumentazione", "PC", "Monitor"];
const STRUTTURA = new Set(["Sede", "Dipartimento", "Linea di produzione", "Categoria", "Controllo Ambientale"]);
const RE_ART = /(MAC|ATT|STR)\d{4}/;
const RE_POST = /\b[A-Z]{2}-\d{3}\b/;

const S = {
  dati: null,        // file importato
  mod: [],           // registro modifiche
  conf: {},          // operatore, dispositivo, ultima postazione
  nodi: new Map(),   // vista corrente: base + modifiche
  figli: new Map(),
  perArt: new Map(),
  perSer: new Map(),
  verificati: new Map(), // ms asset -> ms postazione
  mancanti: new Map(),
  postOk: new Set(),
  view: "home",
  post: null,
  cerca: "",
};

/* ---------- IndexedDB ---------- */
const idb = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open("censimento-mainsim", 1);
      r.onupgradeneeded = () => r.result.createObjectStore("kv");
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  get(k) {
    return new Promise((res, rej) => {
      const q = this.db.transaction("kv").objectStore("kv").get(k);
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  },
  set(k, v) {
    return new Promise((res, rej) => {
      const t = this.db.transaction("kv", "readwrite");
      t.objectStore("kv").put(v, k);
      t.oncomplete = () => res(); t.onerror = () => rej(t.error);
    });
  },
};

/* ---------- utilità ---------- */
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const norm = (v) => String(v ?? "").toUpperCase().replace(/[\s\-_.\/]/g, "");
const isPost = (n) => !!n && (n.cls === "Postazione" || String(n.cls || "").startsWith("Post"));
const isStruttura = (n) => STRUTTURA.has(n.cls);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2)).slice(0, 12);
const ora = () => new Date().toISOString();

let toastTimer;
function toast(msg, bad) {
  const t = $("#toast");
  t.textContent = msg; t.className = "toast" + (bad ? " bad" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), bad ? 4500 : 2200);
}
function feedback(ok = true) {
  try { navigator.vibrate && navigator.vibrate(ok ? 60 : [80, 60, 80]); } catch (_) {}
  try {
    const ctx = feedback.ctx || (feedback.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = ok ? 1400 : 300; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + (ok ? 0.08 : 0.25));
  } catch (_) {}
}

/* ---------- modello ---------- */
/* Spostamenti in "da assegnare" da verificare.
   Se un operatore toglie un asset e lo mette "da assegnare" DOPO che un altro operatore lo aveva messo in una postazione,
   lo spostamento non si applica da solo: l'asset resta nella postazione finché qualcuno approva o scarta
   (eventi conferma_spostamento / scarta_spostamento, che passano tra i telefoni come le altre modifiche).
   Il caso opposto (prima "da assegnare", poi in una postazione) si applica subito: vale l'ultima modifica. */
function calcolaSospesi(mod) {
  const base = new Map((S.dati?.nodi || []).map((n) => [n.ms, n]));
  for (const m of mod) if (m.tipo === "nuova_postazione" || m.tipo === "nuovo_asset") base.set(m.ms, { ms: m.ms, ...m.dati });
  const confermati = new Set(), scartati = new Set();
  for (const m of mod) { if (m.tipo === "conferma_spostamento") confermati.add(m.rif); if (m.tipo === "scarta_spostamento") scartati.add(m.rif); }
  const daAssegnare = (m) => !!m.daAssegnare || /da assegnare/i.test(base.get(m.a)?.t || "");
  const sospesi = new Map(), ultimo = new Map();   // ms -> ultimo spostamento valido
  for (const m of mod) {
    if (m.tipo !== "sposta" || scartati.has(m.id)) continue;
    const prima = ultimo.get(m.ms);
    if (!confermati.has(m.id) && daAssegnare(m) && prima && (prima.op || "") !== (m.op || "") && isPost(base.get(prima.a))) {
      sospesi.set(m.id, { e: m, prima });
      continue;   // non applicato: per il confronto successivo resta valido lo spostamento nella postazione
    }
    ultimo.set(m.ms, m);
  }
  return { sospesi, scartati };
}

/* ---------- stato acquisito ----------
   Svuotando le modifiche (dopo l'import in MAINSIM) asset approvati, mancanti, postazioni verificate e anomalie rinviate
   restano: passano in S.base (IndexedDB "base"), che non si esporta come modifiche e viaggia solo nel file completo.
   Gli asset/postazioni nuovi (ms "N-...") vengono ricollegati ai nodi veri al primo file dati che li contiene. */
function fotografaBase() {
  const ver = [...S.verificati], manc = [...S.mancanti], postOk = [...S.postOk], rinv = [...S.rinviate];
  const nuovi = { ...(S.base?.nuovi || {}) };
  const tieni = (ms) => {
    while (ms && String(ms).startsWith("N-") && !nuovi[ms]) {
      const n = S.nodi.get(ms); if (!n) return;
      nuovi[ms] = { art: n.art || "", t: n.t || "", cls: n.cls || "", prt: n.prt || "", s: n.s || "" };
      ms = n.prt;
    }
  };
  for (const [ms, p] of ver.concat(manc)) { tieni(ms); tieni(p); }
  for (const p of postOk) tieni(p);
  // controlli su nuovi non ancora ricollegati (nascosti perché il nodo non c'è): si conservano
  const B = S.base || {}, fantasma = (ms) => !S.nodi.has(ms) && !!nuovi[ms];
  for (const [k, L] of [["ver", ver], ["manc", manc]]) for (const x of B[k] || []) if (fantasma(x[0]) && !L.some((y) => y[0] === x[0])) L.push(x);
  for (const p of B.postOk || []) if (fantasma(p) && !postOk.includes(p)) postOk.push(p);
  return { ver, manc, postOk, rinv, nuovi, riv: { ...(B.riv || {}) } };
}
function rimappaBase(dati) {
  const B = S.base; if (!B || !Object.keys(B.nuovi || {}).length) return new Map();
  const N = (x) => String(x || "").trim().toUpperCase().replace(/\s+/g, " ");
  const map = new Map(), usati = new Set();
  // 1. corrispondenza esatta scritta da crea_dati.py (codici assegnati da MAINSIM alle righe INSERIRE)
  const presenti = new Set(dati.nodi.map((n) => n.ms));
  for (const ms of Object.keys(B.nuovi)) {
    const t = dati.mappa?.[ms];
    if (t && presenti.has(t) && !usati.has(t)) { map.set(ms, t); usati.add(t); }
  }
  // 2. per gli altri: codice ART, oppure padre + descrizione + seriale
  for (let giro = 0, fatto = true; fatto && giro < 10; giro++) {
    fatto = false;
    const gruppi = new Map();   // chiave -> ms nuovi ancora da collegare
    for (const [ms, d] of Object.entries(B.nuovi)) {
      if (map.has(ms)) continue;
      const prt = String(d.prt).startsWith("N-") ? map.get(d.prt) : d.prt;
      if (!d.art && !prt) continue;   // padre nuovo non ancora collegato: al giro dopo
      const k = d.art && !/^N-/.test(d.art) ? "A|" + N(d.art) : "T|" + prt + "|" + N(d.t) + "|" + N(d.s);
      if (!gruppi.has(k)) gruppi.set(k, []); gruppi.get(k).push(ms);
    }
    for (const [k, lista] of gruppi) {
      const [tipo, a, b, c] = k.split("|");
      const cand = dati.nodi.filter((n) => !usati.has(n.ms) && (tipo === "A" ? N(n.art) === a : n.prt === a && N(n.t) === b && (!c || N(n.s) === c)));
      if (cand.length !== lista.length) continue;   // ambiguo: meglio non collegare
      lista.sort(); cand.sort((x, y) => String(x.ms).localeCompare(String(y.ms)));
      lista.forEach((ms, i) => { map.set(ms, cand[i].ms); usati.add(cand[i].ms); fatto = true; });
    }
  }
  // i nuovi non ritrovati restano col codice provvisorio: un file dati successivo (con la mappa) può ancora ricollegarli
  const m = (x) => map.get(x) ?? x;
  B.ver = B.ver.map(([a, p]) => [m(a), m(p)]);
  B.manc = B.manc.map(([a, p]) => [m(a), m(p)]);
  B.postOk = B.postOk.map(m);
  const resto = {};
  for (const [ms, d] of Object.entries(B.nuovi)) if (!map.has(ms)) resto[ms] = { ...d, prt: m(d.prt) };
  B.nuovi = resto;
  // un "arrivato" che ora risulta essere un nuovo creato nell'app (appena ricollegato) non è un cambiamento di MAINSIM
  const ricollegati = new Set(map.values());
  if (B.riv) B.riv = Object.fromEntries(Object.entries(B.riv)
    .map(([p, r]) => [m(p), { ...r, entrati: r.entrati.map(m).filter((x) => !ricollegati.has(x)), usciti: r.usciti.map(m) }])
    .filter(([, r]) => r.entrati.length || r.usciti.length));
  idb.set("base", B);
  return map;
}
// Aggiunge i controlli acquisiti di un file (export di un collega) a quelli di questo telefono.
// Un asset già approvato o segnato mancante qui non viene toccato. Con applica=false conta soltanto.
function unisciBase(fb, applica) {
  if (!fb) return 0;
  const B = S.base || { ver: [], manc: [], postOk: [], rinv: [], nuovi: {} };
  const visti = new Set([...(B.ver || []), ...(B.manc || [])].map(([ms]) => ms));
  const po = new Set(B.postOk || []), ri = new Set(B.rinv || []);
  const add = { ver: [], manc: [], postOk: [], rinv: [] };
  for (const k of ["ver", "manc"]) for (const [ms, p] of fb[k] || []) if (!visti.has(ms)) { visti.add(ms); add[k].push([ms, p]); }
  for (const p of fb.postOk || []) if (!po.has(p)) { po.add(p); add.postOk.push(p); }
  for (const k of fb.rinv || []) if (!ri.has(k)) { ri.add(k); add.rinv.push(k); }
  const n = add.ver.length + add.manc.length + add.postOk.length + add.rinv.length;
  if (applica && n) {
    S.base = { ver: (B.ver || []).concat(add.ver), manc: (B.manc || []).concat(add.manc), postOk: (B.postOk || []).concat(add.postOk),
      rinv: (B.rinv || []).concat(add.rinv), nuovi: { ...(fb.nuovi || {}), ...(B.nuovi || {}) }, riv: { ...(fb.riv || {}), ...(B.riv || {}) } };
    idb.set("base", S.base);
    if (S.dati && Object.keys(S.base.nuovi).some((ms) => !S.nodi.has(ms))) rimappaBase(S.dati);
  }
  return n;
}
// Contenuto delle postazioni verificate prima di caricare un nuovo file dati
function fotoPostazioni() {
  const out = {};
  if (S.dati) for (const p of S.postOk) out[p] = attesi(p).map((x) => x.ms);
  return out;
}
// Dopo il caricamento: le postazioni verificate in cui MAINSIM ha aggiunto o tolto asset vanno riverificate
function confrontaPostazioni(prima, map, fonte) {
  const m = (x) => map.get(x) ?? x;
  let n = 0;
  for (const [p0, lista] of Object.entries(prima)) {
    const p = m(p0);
    if (!S.nodi.has(p)) continue;
    const ora = attesi(p).map((x) => x.ms), oraS = new Set(ora), primaS = new Set(lista.map(m));
    const entrati = ora.filter((x) => !primaS.has(x));
    const usciti = [...primaS].filter((x) => !oraS.has(x) && !String(x).startsWith("N-"));   // N- non ricollegati: non sono usciti
    if (!entrati.length && !usciti.length) continue;
    if (!S.base) S.base = { ver: [], manc: [], postOk: [], rinv: [], nuovi: {} };
    const r = (S.base.riv ||= {})[p] || { entrati: [], usciti: [] };
    S.base.riv[p] = { entrati: [...new Set(r.entrati.concat(entrati))], usciti: [...new Set(r.usciti.concat(usciti))], fonte };
    n++;
  }
  if (n) idb.set("base", S.base);
  return n;
}
function daRiverificare(p) { return !!(S.base?.riv?.[p] && S.postOk.has(p)); }
function boxRiverifica(p) {
  const r = S.base?.riv?.[p]; if (!r || !S.postOk.has(p)) return "";
  const elenco = (L) => L.map((ms) => esc(etichetta(ms))).join(", ");
  return `<div class="anom-box"><b>Da riverificare:</b> dopo la verifica il contenuto è cambiato in MAINSIM${r.fonte ? " (" + esc(r.fonte) + ")" : ""}.
    ${r.entrati.length ? `<br>Arrivati: ${elenco(r.entrati)}` : ""}${r.usciti.length ? `<br>Usciti: ${elenco(r.usciti)}` : ""}
    <br>Controlla e premi di nuovo "Postazione verificata".</div>`;
}
async function svuotaModifiche() {
  S.base = fotografaBase(); await idb.set("base", S.base);
  S.mod = []; await idb.set("mod", S.mod); S.conf.esportato = 0; idb.set("conf", S.conf);
}

function ricostruisci() {
  S.nodi = new Map();
  for (const n of S.dati?.nodi || []) S.nodi.set(n.ms, { ...n });
  const { sospesi, scartati } = calcolaSospesi(S.mod);
  S.sospesi = [...sospesi.values()];
  S.verificati = new Map(); S.mancanti = new Map(); S.postOk = new Set(); S.rinviate = new Set(); S.note = new Map();
  const B = S.base || {};   // stato di verifica acquisito prima dell'ultimo "Svuota modifiche"
  for (const [ms, p] of B.ver || []) S.verificati.set(ms, p);
  for (const [ms, p] of B.manc || []) S.mancanti.set(ms, p);
  for (const p of B.postOk || []) S.postOk.add(p);
  for (const k of B.rinv || []) S.rinviate.add(k);
  S._anom = null;
  if (S.dati && !S._anomBase) S._anomBase = new Set(calcolaAnomalie(new Map(S.dati.nodi.map((n) => [n.ms, n]))).map((a) => a.k));
  for (const m of S.mod) {
    const n = S.nodi.get(m.ms);
    switch (m.tipo) {
      case "nuova_postazione":
      case "nuovo_asset":
        S.nodi.set(m.ms, { ms: m.ms, nuovo: true, st: "In servizio", ...m.dati });
        break;
      case "sposta":
        if (n && !sospesi.has(m.id) && !scartati.has(m.id)) n.prt = m.a;
        break;
      case "modifica":
        if (n) Object.assign(n, m.campi);
        break;
      case "verifica":
        S.verificati.set(m.ms, m.post); S.mancanti.delete(m.ms);
        break;
      case "mancante":
        S.mancanti.set(m.ms, m.post); S.verificati.delete(m.ms);
        break;
      case "postazione_verificata":
        S.postOk.add(m.post);
        break;
      case "anomalia_rinviata":
        S.rinviate.add(m.chiave);
        break;
      case "nota":
        if (m.testo) S.note.set(m.ms, m.testo); else S.note.delete(m.ms);
        break;
      case "dismissione":
        if (n) { n.st = "Dismesso"; if (m.a) n.prt = m.a; }
        S.verificati.delete(m.ms); S.mancanti.delete(m.ms);
        break;
    }
  }
  // controlli di nodi che non ci sono (nuovi non ancora ricollegati): restano in S.base ma non si contano
  for (const ms of [...S.verificati.keys()]) if (!S.nodi.has(ms)) S.verificati.delete(ms);
  for (const ms of [...S.mancanti.keys()]) if (!S.nodi.has(ms)) S.mancanti.delete(ms);
  for (const p of [...S.postOk]) if (!S.nodi.has(p)) S.postOk.delete(p);
  S.figli = new Map(); S.perArt = new Map(); S.perSer = new Map();
  const add = (map, k, v) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push(v); };
  for (const n of S.nodi.values()) {
    add(S.figli, n.prt, n.ms);
    add(S.perArt, norm(n.art), n.ms);
    if (n.s && norm(n.s).length >= 4) add(S.perSer, norm(n.s), n.ms);
  }
}
function postazioneDi(ms) {
  let n = S.nodi.get(ms), guard = 0;
  while (n && n.prt && guard++ < 40) {
    n = S.nodi.get(n.prt);
    if (isPost(n)) return n.ms;
  }
  return null;
}
function percorso(ms) {
  const out = []; let n = S.nodi.get(ms), guard = 0;
  while (n && n.prt && guard++ < 40) { n = S.nodi.get(n.prt); if (n) out.unshift(n.t || n.art || ""); }
  return out.slice(1).join(" › ");
}
function etichetta(ms) {
  const n = S.nodi.get(ms);
  if (!n) return ms;
  return [n.art, n.t].filter(Boolean).join(" – ");
}
function attesi(post) {
  const out = [];
  const visita = (ms, liv) => {
    for (const c of S.figli.get(ms) || []) {
      const n = S.nodi.get(c);
      if (!n || isPost(n)) continue;
      const contenitore = !n.art && (S.figli.get(c) || []).length > 0; // es. "Slot 1" dentro un banco
      if (!isStruttura(n) && !contenitore && n.st !== "Cancellato") out.push({ ms: c, liv });
      visita(c, liv + 1);
    }
  };
  visita(post, 0);
  return out;
}
function statoAsset(ms, post) {
  if (S.mancanti.get(ms) === post) return "miss";
  if (S.verificati.get(ms) === post) return "ok";
  return "";
}
async function registra(m) {
  m.id = uid(); m.ts = ora(); m.op = S.conf.operatore || "";
  S.mod.push(m);
  await idb.set("mod", S.mod);
  ricostruisci();
  aggiornaSync();
}
async function salvaNota(ms, testo) {
  testo = String(testo || "").trim();
  if (testo === (S.note.get(ms) || "")) return false;
  await registra({ tipo: "nota", ms, testo, prima: S.note.get(ms) || "" });
  return true;
}
async function annulla(id) {
  const ids = new Set(String(id).split(","));
  S.mod = S.mod.filter((m) => !ids.has(m.id));
  await idb.set("mod", S.mod);
  ricostruisci(); aggiornaSync(); render();
}
function aggiornaSync() {
  $("#sync").textContent = S.mod.length ? S.mod.length + " modifiche" : "";
}

/* ---------- anomalie anagrafiche ---------- */
const RE_REPARTI = /^REPARTO (SMT|THT|COLLAUDI|CABLAGGI|LOGISTICA)/i;
const RE_COD_ASSET = /^(MAC|ATT|STR)\d{4}$/;
const RE_COD_POST = /^[A-Z]{2}-\d{3}$/;
const SERIALI_FINTI = /^(SN)*0*\d{0,3}$|^(NA|N\/?A|XX+|-+|SN ?XXX|SN ?SN ?\d{3})$/i;
const GRUPPI_ANOM = [
  ["post-doppio", "Codice postazione usato più volte", "Assegna un codice diverso a una delle postazioni."],
  ["post-senza", "Postazione senza codice", "Apri la postazione e usa \"Modifica codice\" (o leggi l'etichetta)."],
  ["post-formato", "Codice postazione non nel formato XX-000", "Correggi il codice dalla postazione."],
  ["mac-senza", "Macchina (MAC) senza postazione", "Vai nella postazione dove si trova e scansionala: l'app chiede di spostarla."],
  ["sede", "Asset appeso direttamente alla sede", "Scansionalo nella postazione dove si trova."],
  ["art-doppio", "Stesso codice ART su più asset", "Verifica sull'oggetto quale dei due tiene il codice; scrivi nelle note l'etichetta vera dell'altro (il codice ART va corretto in MAINSIM)."],
  ["classe", "Codice MAC ma classe non Macchinario", "Da correggere in MAINSIM (classe Macchinario)."],
  ["senza-art", "Asset senza codice ART sotto una postazione", "Etichettalo e scrivi il codice nelle note (il codice ART va inserito in MAINSIM)."],
  ["seriale", "Stesso seriale su asset diversi", "Leggi il seriale sugli oggetti e correggi quello sbagliato."],
  ["master-zero", "PN del master senza lo 0 iniziale", "Il PN (campo Modello) dei master è di 11 cifre e inizia con 0: qui ne ha 10, lo zero si è perso. Controlla l'etichetta e correggi il Modello dalla scheda asset."],
  ["master-pn", "PN del master non di 11 cifre", "Il PN (campo Modello) dei master è di 11 cifre e inizia con 0 (es. 05090200465). Leggilo sull'oggetto o sulla distinta e correggi il Modello."],
  ["master-alfa", "PN del master non numerico (da confermare)", "Il PN dei master di solito è di 11 cifre che iniziano con 0. Questo è alfanumerico: per alcuni master (es. cablaggi) potrebbe essere una codifica diversa. Verifica e, se è giusto, rinvia l'anomalia."],
];
const TPL_MASTER = /MASTER/i;   // "Template 50x25_Master", "Template 21x9_MASTER"
// Master = attrezzatura con template etichetta MASTER; senza template (file dati vecchi, asset nuovi dell'app)
// la descrizione deve iniziare con "MASTER". Gli EVB "...interfaccia A2B master" non sono master.
function isMaster(n) { return n.cls === "Attrezzatura" && (n.tpl ? TPL_MASTER.test(n.tpl) : /^\s*MASTER\b/i.test(n.t || "")); }
function calcolaAnomalie(nodi) {
  const figli = new Map();
  for (const n of nodi.values()) { if (!figli.has(n.prt)) figli.set(n.prt, []); figli.get(n.prt).push(n.ms); }
  const su = (n) => { const out = []; let x = n, g = 0; while (x && x.prt && g++ < 40) { x = nodi.get(x.prt); if (x) out.push(x); } return out; };
  const attivo = (n) => n.st !== "Cancellato" && n.st !== "Dismesso";
  const inPerimetro = (n) => su(n).some((a) => a.cls === "Dipartimento" && RE_REPARTI.test(a.t || ""));
  const postDi = (n) => su(n).find(isPost) || null;
  const foglia = (p) => !(figli.get(p.ms) || []).some((c) => isPost(nodi.get(c)));
  const out = [];
  const add = (g, ms, t) => out.push({ g, ms, t, k: g + ":" + ms.join(",") });
  const perCod = new Map(), perSer = new Map();
  for (const n of nodi.values()) {
    if (!attivo(n)) continue;
    if (isPost(n)) {
      if (!inPerimetro(n) || !foglia(n)) continue;
      const a = String(n.art || "").toUpperCase();
      if (!a || /XXX/.test(a) || a === String(n.t || "").toUpperCase()) add("post-senza", [n.ms], (n.t || "") + (a ? ` (codice "${a}")` : ""));
      else if (!RE_COD_POST.test(a)) add("post-formato", [n.ms], `${a} – ${n.t || ""}`);
      if (a && !/XXX/.test(a)) { const k = "P" + norm(a); if (!perCod.has(k)) perCod.set(k, []); perCod.get(k).push(n.ms); }
      continue;
    }
    if (isStruttura(n)) continue;
    const art = String(n.art || "").toUpperCase();
    if (RE_COD_ASSET.test(art)) { const k = "A" + art; if (!perCod.has(k)) perCod.set(k, []); perCod.get(k).push(n.ms); }
    const padre = nodi.get(n.prt);
    // aree ESD, impianti e strumenti condivisi stanno giustamente a livello di sede
    if (padre && padre.cls === "Sede" && (n.cls === "Attrezzatura" || n.cls === "Macchinario") && !/^AREA ESD/i.test(n.t || "")) add("sede", [n.ms], `${art || "senza codice"} – ${n.t || ""}`);
    if (art.startsWith("MAC") && n.cls && n.cls !== "Macchinario") add("classe", [n.ms], `${art} – ${n.t || ""} (classe ${n.cls})`);
    if (isMaster(n)) {   // PN nel campo Modello, sempre letto come testo: 11 cifre che iniziano con 0
      const pn = String(n.m || "").trim(), chi = `${art || "senza codice"} – ${n.t || ""}`;
      if (/^[1-9]\d{9}$/.test(pn)) add("master-zero", [n.ms], `${chi}: ${pn} → 0${pn}`);
      else if (/^\d+$/.test(pn) && !/^0\d{10}$/.test(pn)) add("master-pn", [n.ms], `${chi}: ${pn} (${pn.length} cifre)`);
      else if (pn && !/^\d+$/.test(pn)) add("master-alfa", [n.ms], `${chi}: ${pn}`);
    }
    if (!inPerimetro(n)) continue;
    const post = postDi(n);
    if (art.startsWith("MAC") && !post) add("mac-senza", [n.ms], `${art} – ${n.t || ""}`);
    const contenitore = (!art && (figli.get(n.ms) || []).length > 0) || /^(slot|so[c]?ket)\s*\d+$/i.test(String(n.t || "").trim()); // posizioni interne dei banchi
    if (post && !RE_COD_ASSET.test(art) && !contenitore && n.cls !== "Monitor" && n.cls !== "PC" && !/BARCODE/i.test(n.t || "")) add("senza-art", [n.ms], `${art ? '"' + art + '"' : "senza codice"} – ${n.t || ""}`);
    const s = String(n.s || "").trim();
    if (RE_COD_ASSET.test(art) && s.length >= 5 && !SERIALI_FINTI.test(s) && !/^(DA|PROXIMA)-/i.test(s)) { const k = norm(s); if (!perSer.has(k)) perSer.set(k, []); perSer.get(k).push(n.ms); }
  }
  for (const [k, L] of perCod) if (L.length > 1) add(k[0] === "P" ? "post-doppio" : "art-doppio", L, k.slice(1) + ": " + L.map((ms) => nodi.get(ms).t).join(" | "));
  for (const [k, L] of perSer) if (L.length > 1 && new Set(L.map((ms) => nodi.get(ms).art)).size > 1) add("seriale", L, "S/N " + nodi.get(L[0]).s + ": " + L.map((ms) => nodi.get(ms).art).join(", "));
  return out;
}
function anomalie() {
  if (!S._anom) S._anom = calcolaAnomalie(S.nodi);
  return S._anom;
}
const ANOM_BREVE = { "post-doppio": "Codice postazione doppio", "post-senza": "Postazione senza codice", "post-formato": "Codice non XX-000", "mac-senza": "MAC senza postazione", sede: "Appeso alla sede", "art-doppio": "Codice ART doppio", classe: "Classe errata", "senza-art": "Senza codice ART", seriale: "Seriale doppio", "master-zero": "PN master senza 0", "master-pn": "PN master non a 11 cifre", "master-alfa": "PN master da confermare" };
// ms -> anomalie aperte (non rinviate) di quel nodo; si ricalcola insieme alle anomalie
function anomaliePerNodo() {
  const A = anomalie();
  if (S._anomNodiDi === A && S._anomNodiRinv === S.rinviate) return S._anomNodi;
  const out = new Map();
  for (const a of A) {
    if (S.rinviate.has(a.k)) continue;
    const g = GRUPPI_ANOM.find((x) => x[0] === a.g) || [a.g, a.g, ""];
    for (const ms of a.ms) { if (!out.has(ms)) out.set(ms, []); out.get(ms).push({ ...a, titolo: g[1], aiuto: g[2], breve: ANOM_BREVE[a.g] || g[1] }); }
  }
  S._anomNodi = out; S._anomNodiDi = A; S._anomNodiRinv = S.rinviate;
  return out;
}
function pillAnomalie(ms) {
  const L = anomaliePerNodo().get(ms);
  if (!L) return "";
  return L.length === 1 ? `<span class="pill anom">⚠ ${esc(L[0].breve)}</span>` : `<span class="pill anom">⚠ ${L.length} anomalie</span>`;
}
// riquadro nella scheda: cosa non va e come si risolve
function boxAnomalie(ms) {
  const L = anomaliePerNodo().get(ms);
  if (!L) return "";
  return `<div class="anom-box">${L.map((a) => {
    const altri = a.ms.filter((x) => x !== ms);
    return `<p><b>⚠ ${esc(a.titolo)}</b><br>${esc(a.aiuto)}${altri.length ? `<br><span class="muted">Anche su: ${altri.map((x) => esc(etichetta(x)) + (percorso(x) ? " (" + esc(percorso(x)) + ")" : "")).join("; ")}</span>` : ""}</p>`;
  }).join("")}</div>`;
}

/* ---------- interpretazione codici ---------- */
function risolvi(codice) {
  const c = String(codice || "").trim();
  if (!c) return { tipo: "vuoto" };
  const prove = [norm(c)];
  const a = c.toUpperCase().match(RE_ART); if (a) prove.push(norm(a[0]));
  const p = c.toUpperCase().match(RE_POST); if (p) prove.push(norm(p[0]));
  for (const k of prove) {
    const hit = (S.perArt.get(k) || []).filter((ms) => S.nodi.get(ms)?.st !== "Cancellato");
    if (hit.length) return { tipo: isPost(S.nodi.get(hit[0])) ? "post" : "asset", ms: hit, via: "codice" };
  }
  const ser = (S.perSer.get(norm(c)) || []).filter((ms) => !isPost(S.nodi.get(ms)));
  if (ser.length) return { tipo: "asset", ms: ser, via: "seriale" };
  return { tipo: "ignoto", codice: c.toUpperCase().match(RE_ART)?.[0] || c };
}

async function suCodice(codice) {
  const r = risolvi(codice);
  if (r.tipo === "vuoto") return;
  if (r.tipo === "post") {
    feedback(true);
    if (r.ms.length > 1) return scegli("Più postazioni con questo codice", r.ms, (ms) => apriPostazione(ms));
    return apriPostazione(r.ms[0]);
  }
  if (r.tipo === "asset") {
    feedback(true);
    if (r.ms.length > 1) return scegli(`Più asset con questo ${r.via}`, r.ms, (ms) => gestisciAsset(ms, r.via));
    return gestisciAsset(r.ms[0], r.via);
  }
  feedback(false);
  pausaScanner();
  codiceIgnoto(r.codice);
}

async function gestisciAsset(ms, via) {
  if (!S.post) { pausaScanner(); return schedaAsset(ms, "Prima apri una postazione per associare gli asset."); }
  const dove = postazioneDi(ms);
  if (dove === S.post) {
    if (statoAsset(ms, S.post) !== "ok") await registra({ tipo: "verifica", ms, post: S.post });
    toast("✓ " + etichetta(ms) + (via === "seriale" ? " (da seriale)" : ""));
    ultimoLetto("✓ " + etichetta(ms));
    render();
    return;
  }
  pausaScanner();
  const n = S.nodi.get(ms);
  const qui = S.nodi.get(S.post);
  const oggi = dove ? `<b class="code">${esc(S.nodi.get(dove).art || "")}</b> ${esc(S.nodi.get(dove).t)}<br><span class="muted">${esc(percorso(dove))}</span>`
                    : `nessuna postazione<br><span class="muted">${esc(percorso(ms) || "senza posizione")}</span>`;
  apriSheet(`
    <h1>Spostare l'asset?</h1>
    <p><b class="code">${esc(n.art || "")}</b> ${esc(n.t)}${n.s ? `<br><span class="muted">S/N ${esc(n.s)}</span>` : ""}</p>
    <div class="panel"><p class="muted">Oggi in MAINSIM è in</p><p>${oggi}</p></div>
    <div class="panel"><p class="muted">L'hai trovato in</p><p><b class="code">${esc(qui.art || "")}</b> ${esc(qui.t)}</p></div>
    <div class="actions">
      <button class="btn primary" data-act="sposta">Sposta qui</button>
      <button class="btn" data-act="scheda">Apri scheda asset</button>
      <button class="btn" data-act="chiudi">Non spostare</button>
    </div>`, async (act) => {
      if (act === "sposta") {
        await registra({ tipo: "sposta", ms, da: n.prt || "", a: S.post });
        await registra({ tipo: "verifica", ms, post: S.post });
        chiudiSheet(); toast("Spostato in " + (qui.art || qui.t)); render(); riprendiScanner();
      } else if (act === "scheda") { chiudiSheet(); schedaAsset(ms); }
      else { chiudiSheet(); riprendiScanner(); }
    });
}

function codiceIgnoto(codice) {
  const qui = S.post ? S.nodi.get(S.post) : null;
  apriSheet(`
    <h1>Codice non trovato</h1>
    <p>Il codice <b class="code">${esc(codice)}</b> non c'è nei dati MAINSIM caricati (né come codice ART né come seriale).</p>
    <div class="actions">
      ${qui ? `<button class="btn primary" data-act="asset">Nuovo asset in ${esc(qui.art || qui.t)}</button>` : ""}
      ${qui ? `<button class="btn" data-act="assegna">Assegna come codice di ${esc(qui.art || qui.t)}</button>` : ""}
      <button class="btn${qui ? "" : " primary"}" data-act="post">Nuova postazione con questo codice</button>
      <button class="btn" data-act="chiudi">Annulla</button>
    </div>`, (act) => {
      chiudiSheet();
      if (act === "asset") formNuovoAsset(codice);
      else if (act === "assegna") schedaPostazione(codice);
      else if (act === "post") formNuovaPostazione(codice);
      else riprendiScanner();
    });
}

function scegli(titolo, lista, fn) {
  pausaScanner();
  apriSheet(`<h1>${esc(titolo)}</h1><div class="list">${lista.map((ms) =>
    `<button class="item" data-act="${esc(ms)}"><span class="t">${esc(etichetta(ms))}</span><span class="sub">${esc(percorso(ms))}</span></button>`).join("")}</div>
    <button class="btn" data-act="__chiudi">Annulla</button>`, (act) => {
      chiudiSheet();
      if (act !== "__chiudi") fn(act); else riprendiScanner();
    });
}

/* ---------- schede e moduli ---------- */
let sheetHandler = null;
function apriSheet(html, handler) {
  $("#sheet").innerHTML = html; sheetHandler = handler; $("#modal").hidden = false;
  const f = $("#sheet").querySelector("input,select,textarea"); if (f) setTimeout(() => f.focus(), 50);
}
function chiudiSheet() { $("#modal").hidden = true; $("#sheet").innerHTML = ""; sheetHandler = null; }

// --- Suggerimenti produttore / modello dal catalogo MAINSIM ---
// Raggruppa senza distinguere maiuscole e propone la grafia più usata.
function contaValori(lista) {
  const g = new Map();
  for (const v0 of lista) {
    const v = (v0 || "").trim(); if (!v) continue;
    const k = v.toLowerCase(), e = g.get(k) || { n: 0, grafie: new Map() };
    e.n++; e.grafie.set(v, (e.grafie.get(v) || 0) + 1); g.set(k, e);
  }
  return [...g.values()].sort((a, b) => b.n - a.n).map((e) => [...e.grafie].sort((a, b) => b[1] - a[1])[0][0]);
}
function produttoriCatalogo() { return contaValori([...S.nodi.values()].map((n) => n.pr)); }
function modelliCatalogo(prod) {
  const k = (prod || "").trim().toLowerCase();
  return contaValori([...S.nodi.values()].filter((n) => !k || (n.pr || "").trim().toLowerCase() === k).map((n) => n.m));
}
function produttoreDelModello(mod) {
  const k = (mod || "").trim().toLowerCase(); if (!k) return "";
  const p = contaValori([...S.nodi.values()].filter((n) => (n.m || "").trim().toLowerCase() === k).map((n) => n.pr));
  return p.length === 1 ? p[0] : "";
}
// Descrizioni dal catalogo MAINSIM, in ordine di somiglianza:
// 3 = stesso modello · 2 = modello simile (es. XD5-43TK e XD5-43TK/BEG) · 1 = stesso produttore · 0.5 = solo testo scritto
const normMod = (v) => (v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
function modelliSimili(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const [c, l] = a.length < b.length ? [a, b] : [b, a];
  if (c.length >= 4 && l.startsWith(c)) return true;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i >= 5;
}
function descrizioniSuggerite(prod, mod, testo, escludi) {
  const kp = (prod || "").trim().toLowerCase(), km = normMod(mod);
  const parole = (testo || "").toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const g = new Map();
  for (const n of S.nodi.values()) {
    if (n.ms === escludi || isPost(n)) continue;
    const t = (n.t || "").trim(); if (!t) continue;
    const np = (n.pr || "").trim().toLowerCase(), nm = normMod(n.m);
    let sc = 0;
    if (km && nm === km && (!kp || np === kp)) sc = 3;
    else if (km && modelliSimili(km, nm) && (!kp || np === kp)) sc = 2;
    else if (kp && np === kp) sc = 1;
    if (parole.length) {
      const tl = t.toLowerCase();
      if (!parole.every((w) => tl.includes(w))) continue;
      if (!sc) sc = 0.5;
    }
    if (!sc) continue;
    const k = t.toLowerCase(), e = g.get(k) || { sc: 0, n: 0, grafie: new Map() };
    e.sc = Math.max(e.sc, sc); e.n++; e.grafie.set(t, (e.grafie.get(t) || 0) + 1); g.set(k, e);
  }
  return [...g.values()].sort((a, b) => b.sc - a.sc || b.n - a.n)
    .map((e) => ({ v: [...e.grafie].sort((a, b) => b[1] - a[1])[0][0], sc: e.sc, n: e.n }));
}
// Campo Descrizione: mentre lo usi mostra fino a 8 descrizioni del catalogo (filtrate da ciò che scrivi);
// a campo chiuso segnala solo la descrizione standard dello stesso modello, se diversa da quella scritta.
function collegaDescrizione(selT, pr, m, escludi) {
  const inp = $(selT), box = $(selT + "-sugg");
  if (!inp || !box) return () => {};
  let digitato = false;
  const disegna = (L, tit) => {
    box.innerHTML = L.length ? `<span class="sugg-tit">${esc(tit)}</span>` + L.map((x, i) =>
      `<button type="button" class="chip${x.sc >= 2 && i === 0 ? " chip-top" : ""}" data-sugg="${esc(x.v)}">${esc(x.v)} <small class="muted">${x.n}</small></button>`).join("") : "";
    box.hidden = !L.length;
  };
  const mostra = (attivo) => {
    const q = inp.value.trim().toLowerCase();
    const L = descrizioniSuggerite(pr.value, m.value, digitato ? inp.value : "", escludi);
    if (attivo) return disegna(L.filter((x) => x.v.toLowerCase() !== q).slice(0, 8), "Usate in MAINSIM:");
    const forti = L.filter((x) => x.sc >= 2);
    if (!forti.length || forti[0].v.toLowerCase() === q) return disegna([], "");
    disegna(forti.filter((x) => x.v.toLowerCase() !== q).slice(0, 3), "Stesso modello:");
  };
  inp.addEventListener("input", () => { digitato = true; mostra(true); });
  inp.addEventListener("focus", () => mostra(true));
  inp.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== inp) { digitato = false; mostra(false); } }, 250));
  box.addEventListener("pointerdown", (e) => e.preventDefault());
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sugg]"); if (!b) return;
    e.stopPropagation();
    inp.value = b.dataset.sugg; digitato = false; box.hidden = true;
  });
  return () => mostra(document.activeElement === inp);
}
// opz.scelto(v): dopo la scelta · opz.tutti: non filtra per il testo scritto · opz.titolo: etichetta davanti ai pulsanti
// opz.standard: se il valore scritto è già il primo (il più usato) non propone alternative
function collegaSuggerimenti(sel, fonte, opz = {}) {
  const inp = $(sel), box = $(sel + "-sugg");
  if (!inp || !box) return () => {};
  const mostra = () => {
    const q = inp.value.trim().toLowerCase();
    const tutti = fonte();
    let L = tutti.filter((v) => v.toLowerCase() !== q && (opz.tutti || !q || v.toLowerCase().includes(q))).slice(0, opz.max || 8);
    if (opz.standard && tutti.length && tutti[0].toLowerCase() === q) L = [];
    box.innerHTML = (L.length && opz.titolo ? `<span class="sugg-tit">${esc(opz.titolo)}</span>` : "") +
      L.map((v) => `<button type="button" class="chip${opz.standard && v === tutti[0] ? " chip-top" : ""}" data-sugg="${esc(v)}">${esc(v)}</button>`).join("");
    box.hidden = !L.length;
  };
  inp.addEventListener("input", mostra);
  inp.addEventListener("focus", mostra);
  if (!opz.tutti) inp.addEventListener("blur", () => setTimeout(() => { if (document.activeElement !== inp) box.hidden = true; }, 250));
  box.addEventListener("pointerdown", (e) => e.preventDefault());
  box.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sugg]"); if (!b) return;
    e.stopPropagation();
    inp.value = b.dataset.sugg; box.hidden = true;
    if (opz.scelto) opz.scelto(b.dataset.sugg);
  });
  return mostra;
}
// Produttore → modelli di quel produttore → descrizione usata per quel modello
function collegaProduttoreModello(selPr, selM, selT, escludi) {
  const pr = $(selPr), m = $(selM);
  if (!pr || !m) return;
  const mostraDesc = selT ? collegaDescrizione(selT, pr, m, escludi) : () => {};
  const completaProduttore = (v) => { if (!pr.value.trim()) { const p = produttoreDelModello(v); if (p) pr.value = p; } };
  collegaSuggerimenti(selPr, produttoriCatalogo, { scelto: () => { m.focus(); mostraDesc(); } });
  collegaSuggerimenti(selM, () => modelliCatalogo(pr.value), { scelto: (v) => { completaProduttore(v); mostraDesc(); } });
  m.addEventListener("change", () => { completaProduttore(m.value); mostraDesc(); });
  m.addEventListener("input", mostraDesc);
  pr.addEventListener("change", mostraDesc);
  mostraDesc();
  return mostraDesc;
}

// Sezioni apribili/chiudibili nella pagina postazione: lo stato resta salvato sul telefono
function sezChiusa(k) { return !!(S.conf.sezChiuse && S.conf.sezChiuse[k]); }
document.addEventListener("toggle", (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.dataset.sez) return;
  S.conf.sezChiuse = Object.assign({}, S.conf.sezChiuse, { [d.dataset.sez]: !d.open });
  idb.set("conf", S.conf);
}, true);

function schedaAsset(ms, avviso) {
  const n = S.nodi.get(ms);
  const dove = postazioneDi(ms);
  const st = S.post ? statoAsset(ms, S.post) : "";
  apriSheet(`
    ${avviso ? `<p class="pill move">${esc(avviso)}</p>` : ""}
    <h1><span class="code">${esc(n.art || "senza codice")}</span></h1>
    <p class="muted">${esc(n.cls || "")}${n.nuovo ? " · nuovo" : ""} · ${dove ? "in " + esc(S.nodi.get(dove).art || S.nodi.get(dove).t) : "nessuna postazione"}<br>${esc(percorso(ms))}</p>
    ${boxAnomalie(ms)}
    <label><span>Descrizione</span><input id="f-t" value="${esc(n.t)}" autocomplete="off"></label>
    <div class="sugg" id="f-t-sugg" hidden></div>
    <label><span>Produttore</span><input id="f-pr" value="${esc(n.pr)}" autocomplete="off"></label>
    <div class="sugg" id="f-pr-sugg" hidden></div>
    <label><span>Modello</span><div class="field-scan"><input id="f-m" value="${esc(n.m)}" autocapitalize="characters" autocomplete="off"><button class="btn small" data-act="scan-m" type="button">Scansiona</button></div></label>
    <div class="sugg" id="f-m-sugg" hidden></div>
    <label><span>Seriale</span><div class="field-scan"><input id="f-s" value="${esc(n.s)}" autocapitalize="characters"><button class="btn small" data-act="scan-s" type="button">Scansiona</button></div></label>
    <label><span>Stato</span><select id="f-st">${STATI.concat(STATI.includes(n.st) || !n.st ? [] : [n.st]).map((s) => `<option${s === n.st ? " selected" : ""}>${esc(s)}</option>`).join("")}</select></label>
    <label><span>Note</span><textarea id="f-nota" placeholder="es. etichetta rovinata, da ricodificare…">${esc(S.note.get(ms) || "")}</textarea></label>
    <div class="actions">
      <button class="btn primary" data-act="salva">Salva modifiche</button>
      ${S.post && dove === S.post ? `<div class="row">
        <button class="btn grow" data-act="ok"${st === "ok" ? " disabled" : ""}>✓ Presente</button>
        <button class="btn danger grow" data-act="manca"${st === "miss" ? " disabled" : ""}>✗ Manca</button></div>` : ""}
      ${S.post && dove !== S.post ? `<button class="btn" data-act="sposta">Sposta in ${esc(S.nodi.get(S.post).art || "postazione aperta")}</button>` : ""}
      <button class="btn" data-act="associa">${dove ? "Cambia postazione" : "Associa a una postazione"}</button>
      <div class="panel" id="f-assoc" hidden>
        <label><span>Postazione dove si trova</span><div class="field-scan"><input id="f-post-q" autocapitalize="characters" autocomplete="off" placeholder="codice o nome, es. CO-067"><button class="btn small" type="button" data-act="scan-post">Scansiona</button></div></label>
        <div class="list" id="f-post-res"></div>
      </div>
      ${S.post ? `<button class="btn" data-act="duplica">Nuovo asset con questi dati</button>` : ""}
      <button class="btn" data-act="chiudi">Chiudi</button>
    </div>
    <div class="panel conferma" id="f-conferma" hidden></div>`, async (act) => {
      if (act === "scan-s") return scanCampo("#f-s", "Leggi il seriale");
      if (act === "scan-post") return scanCampo("#f-post-q", "Leggi il codice della postazione");
      if (act === "associa") {
        const box = $("#f-assoc"); box.hidden = !box.hidden;
        if (!box.hidden) { risultatiAssocia(ms); box.scrollIntoView({ block: "nearest", behavior: "smooth" }); $("#f-post-q").focus(); }
        return;
      }
      if (act === "scan-m") return scanCampo("#f-m", "Leggi il modello");

      const NOMI = { t: "Descrizione", s: "Seriale", m: "Modello", pr: "Produttore", st: "Stato" };
      const leggi = () => {
        const campi = {};
        for (const [k, sel] of [["t", "#f-t"], ["s", "#f-s"], ["m", "#f-m"], ["pr", "#f-pr"], ["st", "#f-st"]]) {
          const v = $(sel).value.trim();
          if (v !== (n[k] || "")) campi[k] = v;
        }
        const nota = $("#f-nota").value.trim();
        return { campi, nota, notaCambia: nota !== (S.note.get(ms) || "") };
      };
      const salvaDati = async (d) => {
        if (d.notaCambia) await salvaNota(ms, d.nota);
        if (Object.keys(d.campi).length) await registra({ tipo: "modifica", ms, campi: d.campi, prima: Object.fromEntries(Object.keys(d.campi).map((k) => [k, n[k] || ""])) });
      };
      const azioneStato = async (a) => {
        if (a === "ok") await registra({ tipo: "verifica", ms, post: S.post });
        if (a === "manca") await registra({ tipo: "mancante", ms, post: S.post });
        if (a === "sposta") { await registra({ tipo: "sposta", ms, da: n.prt || "", a: S.post }); await registra({ tipo: "verifica", ms, post: S.post }); }
      };
      const fine = (msg) => { if (msg) toast(msg); chiudiSheet(); render(); riprendiScanner(); };
      const ETICHETTE = { ok: "segna Presente", manca: "segna Manca", sposta: "sposta qui", chiudi: "chiudi", duplica: "crea il nuovo asset" };
      const duplica = () => { chiudiSheet(); formNuovoAsset("", ms); };

      if (act.startsWith("assoc:")) {
        // associa l'asset alla postazione scelta; eventuali dati modificati nella scheda si salvano insieme
        const a = act.slice(6), d = leggi();
        await salvaDati(d);
        if (S.nodi.get(ms).prt !== a) await registra({ tipo: "sposta", ms, da: S.nodi.get(ms).prt || "", a });
        return fine("Associato a " + etichetta(a) + (Object.keys(d.campi).length || d.notaCambia ? " · modifiche salvate" : ""));
      }
      if (act === "conf-no") { $("#f-conferma").hidden = true; return; }
      if (act === "esci") return fine();
      if (act === "duplica-senza") return duplica();
      if (act.startsWith("conf-si:")) {
        const a = act.slice(8), d = leggi();
        await salvaDati(d);
        if (a === "duplica") { toast("Modifiche salvate"); return duplica(); }
        if (a !== "chiudi") await azioneStato(a);
        return fine("Modifiche salvate" + (a !== "chiudi" ? " e asset aggiornato" : ""));
      }

      const d = leggi();
      const cambiato = Object.keys(d.campi).length > 0 || d.notaCambia;
      if (act === "salva") { await salvaDati(d); return fine(cambiato ? "Modifiche salvate" : ""); }
      if ((act === "ok" || act === "manca" || act === "sposta" || act === "chiudi" || act === "duplica") && cambiato) {
        // dati modificati ma non salvati: chiedo conferma prima di procedere
        const righe = Object.entries(d.campi).map(([k, v]) => `<li><b>${NOMI[k]}:</b> "${esc(n[k] || "")}" → "${esc(v)}"</li>`);
        if (d.notaCambia) righe.push(`<li><b>Nota:</b> ${d.nota ? '"' + esc(d.nota) + '"' : "cancellata"}</li>`);
        const box = $("#f-conferma");
        box.innerHTML = `<p><b>Hai modificato i dati di questo asset:</b></p><ul class="lista-mod">${righe.join("")}</ul>
          <button class="btn primary" data-act="conf-si:${act}">Salva modifiche e ${ETICHETTE[act]}</button>
          ${act === "chiudi" ? `<button class="btn danger" data-act="esci">Esci senza salvare</button>` : ""}
          ${act === "duplica" ? `<button class="btn" data-act="duplica-senza">Crea il nuovo asset senza salvare</button>` : ""}
          <button class="btn" data-act="conf-no">Torna alla scheda</button>`;
        box.hidden = false;
        box.scrollIntoView({ block: "nearest", behavior: "smooth" });
        return;
      }
      if (act === "chiudi") return fine();
      if (act === "duplica") return duplica();
      await azioneStato(act);
      fine();
    });
  collegaProduttoreModello("#f-pr", "#f-m", "#f-t", ms);
  $("#f-post-q").addEventListener("input", () => risultatiAssocia(ms));
}
// Elenco delle postazioni (ultimo livello) per associare un asset dalla sua scheda
function risultatiAssocia(ms) {
  const box = $("#f-post-res"); if (!box) return;
  const k = ($("#f-post-q").value || "").trim().toLowerCase();
  const attuale = postazioneDi(ms);
  const foglia = (n) => isPost(n) && n.st !== "Cancellato" && n.st !== "Dismesso" && !(S.figli.get(n.ms) || []).some((c) => isPost(S.nodi.get(c)));
  let L;
  if (!k) L = [S.post, S.conf.ultima].filter((x, i, a) => x && a.indexOf(x) === i && S.nodi.get(x) && x !== attuale).map((x) => S.nodi.get(x));
  else {
    const esatto = norm(k);
    L = [...S.nodi.values()].filter((n) => foglia(n) && n.ms !== attuale && ((n.art || "") + " " + (n.t || "") + " " + percorso(n.ms)).toLowerCase().includes(k))
      .sort((a, b) => (norm(b.art) === esatto) - (norm(a.art) === esatto) || String(a.art || "~").localeCompare(String(b.art || "~"), "it", { numeric: true }))
      .slice(0, 30);
  }
  box.innerHTML = L.map((n) => `<button class="item" type="button" data-act="assoc:${esc(n.ms)}"><span class="t"><span class="code">${esc(n.art || "—")}</span> ${esc(n.t)}</span><span class="sub">${esc(percorso(n.ms))}</span></button>`).join("")
    || `<p class="muted">${k ? `Nessuna postazione per "${esc(k)}".` : "Scrivi il codice o il nome della postazione, oppure scansiona la sua etichetta."}</p>`;
}

function opzioniPadre() {
  const L = [];
  for (const n of S.nodi.values()) {
    if (n.cls === "Dipartimento" || n.cls === "Linea di produzione" || n.cls === "Sede" || (isPost(n) && (S.figli.get(n.ms) || []).some((c) => isPost(S.nodi.get(c))))) {
      L.push({ ms: n.ms, txt: (percorso(n.ms) ? percorso(n.ms) + " › " : "") + n.t });
    }
  }
  return L.sort((a, b) => a.txt.localeCompare(b.txt, "it"));
}
function classiPostazione() {
  const set = new Set();
  for (const n of S.nodi.values()) if (isPost(n) && n.cls !== "Postazione") set.add(n.cls);
  return [...set].sort();
}

function formNuovaPostazione(codice) {
  pausaScanner();
  const padreDefault = S.post ? S.nodi.get(S.post).prt : "";
  apriSheet(`
    <h1>Nuova postazione</h1>
    <label><span>Codice postazione</span><div class="field-scan"><input id="n-art" value="${esc(String(codice || "").toUpperCase())}" autocapitalize="characters" placeholder="es. CO-067"><button class="btn small" type="button" data-act="scan-art">Scansiona</button></div></label>
    <label><span>Nome</span><input id="n-t" placeholder="es. POSTAZIONE EOL"></label>
    <label><span>Classe</span><select id="n-cls">${classiPostazione().map((c) => `<option>${esc(c)}</option>`).join("")}</select></label>
    <label><span>Note</span><textarea id="n-nota"></textarea></label>
    <label><span>Sotto (reparto / linea)</span><input id="n-padre-q" placeholder="Filtra…"><select id="n-prt" size="6">${opzioniPadre().map((o) => `<option value="${esc(o.ms)}"${o.ms === padreDefault ? " selected" : ""}>${esc(o.txt)}</option>`).join("")}</select></label>
    <div class="actions">
      <button class="btn primary" data-act="crea">Crea e apri</button>
      <button class="btn" data-act="chiudi">Annulla</button>
    </div>`, async (act) => {
      if (act === "scan-art") return scanCampo("#n-art", "Leggi il codice postazione");
      if (act !== "crea") { chiudiSheet(); riprendiScanner(); return; }
      const art = $("#n-art").value.trim().toUpperCase(), t = $("#n-t").value.trim(), prt = $("#n-prt").value;
      if (!art || !t || !prt) return toast("Compila codice, nome e posizione", true);
      if ((S.perArt.get(norm(art)) || []).length) return toast("Il codice " + art + " esiste già", true);
      const ms = "N-" + uid();
      const nota = $("#n-nota").value;
      await registra({ tipo: "nuova_postazione", ms, dati: { art, t, cls: $("#n-cls").value, prt } });
      await salvaNota(ms, nota);
      chiudiSheet(); apriPostazione(ms); toast("Postazione " + art + " creata");
    });
  const q = $("#n-padre-q"), sel = $("#n-prt");
  q.addEventListener("input", () => {
    const k = q.value.toLowerCase();
    for (const o of sel.options) o.hidden = k && !o.textContent.toLowerCase().includes(k);
  });
}

function schedaPostazione(codiceLetto) {
  pausaScanner();
  const ms = S.post, p = S.nodi.get(ms);
  const nuovoCodice = codiceLetto ? String(codiceLetto).toUpperCase().trim() : (p.art || "");
  apriSheet(`
    <h1>Modifica postazione</h1>
    <p class="muted">${esc(percorso(ms))}${p.art ? `<br>Codice attuale: <b class="code">${esc(p.art)}</b>` : "<br>Oggi senza codice in MAINSIM"}</p>
    <label><span>Codice postazione</span><div class="field-scan"><input id="p-art" value="${esc(nuovoCodice)}" autocapitalize="characters" placeholder="es. SM-020"><button class="btn small" type="button" data-act="scan-art">Scansiona</button></div></label>
    <label><span>Nome</span><input id="p-t" value="${esc(p.t)}"></label>
    <label><span>Note postazione</span><textarea id="p-nota" placeholder="es. banco spostato, manca etichetta, da riordinare…">${esc(S.note.get(ms) || "")}</textarea></label>
    <div class="actions">
      <button class="btn primary" data-act="salva">Salva</button>
      <button class="btn" data-act="chiudi">Annulla</button>
    </div>`, async (act) => {
      if (act === "scan-art") return scanCampo("#p-art", "Leggi il codice postazione");
      if (act !== "salva") { chiudiSheet(); riprendiScanner(); return; }
      const art = $("#p-art").value.trim().toUpperCase(), t = $("#p-t").value.trim();
      if (!t) return toast("Il nome non può essere vuoto", true);
      const altri = (S.perArt.get(norm(art)) || []).filter((x) => x !== ms);
      if (art && altri.length) return toast(`Il codice ${art} è già usato da ${etichetta(altri[0])}`, true);
      const campi = {};
      if (art !== (p.art || "")) campi.art = art;
      if (t !== (p.t || "")) campi.t = t;
      const notaCambiata = await salvaNota(ms, $("#p-nota").value);
      if (Object.keys(campi).length) await registra({ tipo: "modifica", ms, campi, prima: Object.fromEntries(Object.keys(campi).map((k) => [k, p[k] || ""])) });
      if (Object.keys(campi).length || notaCambiata) toast("Postazione aggiornata");
      chiudiSheet(); render(); riprendiScanner();
    });
}

function categoriaDismessi() {
  for (const n of S.nodi.values()) if (/^ASSET (ROTTAMATI|DISMESSI)$/i.test(String(n.t || "").trim())) return n;
  return null;
}
function dismetti(ms) {
  pausaScanner();
  const n = S.nodi.get(ms), cat = categoriaDismessi();
  apriSheet(`
    <h1>Dismettere l'asset?</h1>
    <p><b class="code">${esc(n.art || "senza codice")}</b> ${esc(n.t)}${n.s ? `<br><span class="muted">S/N ${esc(n.s)}</span>` : ""}</p>
    <div class="panel"><p>Lo stato diventa <b>Dismesso</b> e l'asset ${cat ? `viene spostato in <b>${esc(cat.t)}</b>` : `resta dov'è (categoria dei dismessi non trovata nei dati)`}. Sparisce dall'elenco di questa postazione.</p></div>
    <label><span>Motivo (facoltativo)</span><input id="d-nota" placeholder="es. guasto non riparabile, sostituito da…"></label>
    <div class="actions">
      <button class="btn danger" data-act="si">Dismetti</button>
      <button class="btn" data-act="no">Annulla</button>
    </div>`, async (act) => {
      if (act === "si") {
        await registra({ tipo: "dismissione", ms, post: S.post, da: n.prt || "", a: cat ? cat.ms : "", statoPrima: n.st || "", nota: $("#d-nota").value.trim() });
        toast((n.art || n.t) + " dismesso" + (cat ? " e spostato in " + cat.t : ""));
      }
      chiudiSheet(); render(); riprendiScanner();
    });
}

const RE_DA_ASSEGNARE = /^(asset )?da assegnare$/i;
function categorieDaAssegnare() {
  const L = [];
  for (const n of S.nodi.values()) if (RE_DA_ASSEGNARE.test(String(n.t || "").trim()) && n.st !== "Cancellato") L.push(n);
  return L;
}
// la categoria "da assegnare" più vicina risalendo dalla postazione (di solito quella del reparto), altrimenti quella generale
function destinazioneDaAssegnare(post) {
  let x = S.nodi.get(post), g = 0;
  while (x && g++ < 40) {
    const c = (S.figli.get(x.ms) || []).map((id) => S.nodi.get(id)).find((k) => k && RE_DA_ASSEGNARE.test(String(k.t || "").trim()) && k.st !== "Non in servizio");
    if (c) return c;
    x = x.prt ? S.nodi.get(x.prt) : null;
  }
  return categorieDaAssegnare().find((k) => /^asset da assegnare$/i.test(k.t)) || null;
}
function mettiDaAssegnare(ms) {
  pausaScanner();
  const n = S.nodi.get(ms), dest = destinazioneDaAssegnare(S.post);
  const opzioni = categorieDaAssegnare().map((c) => ({ ms: c.ms, txt: (percorso(c.ms) ? percorso(c.ms) + " › " : "") + c.t }))
    .sort((a, b) => a.txt.localeCompare(b.txt, "it"));
  if (!opzioni.length) return toast("Nei dati non c'è nessuna categoria 'da assegnare'", true);
  apriSheet(`
    <h1>Togliere l'asset dalla postazione?</h1>
    <p><b class="code">${esc(n.art || "senza codice")}</b> ${esc(n.t)}${n.s ? `<br><span class="muted">S/N ${esc(n.s)}</span>` : ""}</p>
    <label><span>Spostalo in</span><select id="da-dest">${opzioni.map((o) => `<option value="${esc(o.ms)}"${dest && o.ms === dest.ms ? " selected" : ""}>${esc(o.txt)}</option>`).join("")}</select></label>
    <label><span>Motivo (facoltativo)</span><input id="da-nota" placeholder="es. non usato in questa postazione, in attesa di collocazione…"></label>
    <div class="actions">
      <button class="btn primary" data-act="si">Sposta in da assegnare</button>
      <button class="btn" data-act="no">Annulla</button>
    </div>`, async (act) => {
      if (act === "si") {
        const a = $("#da-dest").value, nota = $("#da-nota").value.trim();
        await registra({ tipo: "sposta", ms, da: n.prt || "", a, post: S.post, daAssegnare: true, nota });
        toast((n.art || n.t) + " spostato in " + (S.nodi.get(a)?.t || "da assegnare"));
      }
      chiudiSheet(); render(); riprendiScanner();
    });
}

function aggiungiEsistente() {
  pausaScanner();
  const qui = S.nodi.get(S.post);
  apriSheet(`
    <h1>Aggiungi asset già in MAINSIM</h1>
    <p class="muted">In <b class="code">${esc(qui.art || "")}</b> ${esc(qui.t)}. Cerca per codice ART, descrizione, seriale o modello: anche asset di altre postazioni o categorie.</p>
    <input id="e-q" autocomplete="off" placeholder="es. ATT1234, stampante, SC200…">
    <div class="list" id="e-res"><p class="muted">Scrivi almeno 2 caratteri.</p></div>
    <button class="btn" data-act="chiudi">Chiudi</button>`, (act) => {
      chiudiSheet();
      if (act.startsWith("pick:")) gestisciAsset(act.slice(5), "ricerca");
      else riprendiScanner();
    });
}
function risultatiEsistente() {
  const k = $("#e-q").value.trim().toLowerCase();
  const box = $("#e-res");
  if (k.length < 2) { box.innerHTML = `<p class="muted">Scrivi almeno 2 caratteri.</p>`; return; }
  const out = [];
  for (const n of S.nodi.values()) {
    if (isPost(n) || isStruttura(n) || n.st === "Cancellato") continue;
    const testo = [n.art, n.t, n.s, n.m, n.pr].filter(Boolean).join(" ").toLowerCase();
    if (!testo.includes(k)) continue;
    out.push(n);
    if (out.length >= 40) break;
  }
  box.innerHTML = out.map((n) => {
    const dove = postazioneDi(n.ms);
    const qui = dove === S.post;
    const pos = dove ? `in ${S.nodi.get(dove).art || S.nodi.get(dove).t}` : (percorso(n.ms) ? "in " + percorso(n.ms) : "senza posizione");
    return `<button class="item${qui ? " s-ok" : dove ? " s-move" : ""}" data-act="pick:${esc(n.ms)}">
      <span class="t"><span class="code">${esc(n.art || "—")}</span> ${esc(n.t)}</span>${qui ? `<span class="pill ok">Già qui</span>` : ""}
      <span class="sub">${esc([n.pr, n.m].filter(Boolean).join(" "))}${n.s ? " · S/N " + esc(n.s) : ""} · ${esc(pos)}</span></button>`;
  }).join("") || `<p class="muted">Nessun asset trovato.</p>`;
}

function formNuovoAsset(codice, copiaDa) {
  pausaScanner();
  const qui = S.nodi.get(S.post);
  const pn = String(codice || "").toUpperCase().match(RE_ART)?.[0] || "";
  apriSheet(`
    <h1>Nuovo asset</h1>
    <p class="muted">In <b class="code">${esc(qui.art || "")}</b> ${esc(qui.t)}</p>
    <div class="panel">
      <label><span>Copia i dati da un asset del catalogo</span><input id="a-copia-q" autocomplete="off" placeholder="cerca per codice, descrizione, modello…"></label>
      <div class="list" id="a-copia-res"></div>
      <p class="muted" id="a-copia-info">Copia descrizione, classe, modello e produttore. Codice ART e seriale restano da inserire.</p>
    </div>
    <label><span>Codice ART (MAC / ATT / STR)</span><div class="field-scan"><input id="a-art" value="${esc(pn)}" autocapitalize="characters" placeholder="lascia vuoto se non etichettato"><button class="btn small" type="button" data-act="scan-art">Scansiona</button></div></label>
    <label><span>Descrizione</span><input id="a-t" autocomplete="off"></label>
    <div class="sugg" id="a-t-sugg" hidden></div>
    <label><span>Classe</span><select id="a-cls">${CLASSI_ASSET.map((c) => `<option>${esc(c)}</option>`).join("")}</select></label>
    <label><span>Produttore</span><input id="a-pr" autocomplete="off"></label>
    <div class="sugg" id="a-pr-sugg" hidden></div>
    <label><span>Modello</span><div class="field-scan"><input id="a-m" autocapitalize="characters" autocomplete="off"><button class="btn small" type="button" data-act="scan-m">Scansiona</button></div></label>
    <div class="sugg" id="a-m-sugg" hidden></div>
    <label><span>Seriale</span><div class="field-scan"><input id="a-s" value="${esc(pn ? "" : codice || "")}" autocapitalize="characters"><button class="btn small" type="button" data-act="scan-s">Scansiona</button></div></label>
    <label><span>Note</span><textarea id="a-nota"></textarea></label>
    <div class="actions">
      <button class="btn primary" data-act="crea">Aggiungi</button>
      <button class="btn" data-act="chiudi">Annulla</button>
    </div>`, async (act) => {
      if (act === "scan-art") return scanCampo("#a-art", "Leggi il codice ART");
      if (act === "scan-s") return scanCampo("#a-s", "Leggi il seriale");
      if (act === "scan-m") return scanCampo("#a-m", "Leggi il modello");
      if (act.startsWith("copia:")) return copiaDatiAsset(act.slice(6));
      if (act !== "crea") { chiudiSheet(); riprendiScanner(); return; }
      const art = $("#a-art").value.trim().toUpperCase(), t = $("#a-t").value.trim();
      if (!t) return toast("Scrivi almeno la descrizione", true);
      if (art && (S.perArt.get(norm(art)) || []).length) return toast("Il codice " + art + " esiste già: scansionalo per spostarlo", true);
      const ms = "N-" + uid();
      const dati = { art, t, cls: $("#a-cls").value, s: $("#a-s").value.trim(), m: $("#a-m").value.trim(), pr: $("#a-pr").value.trim(), prt: S.post };
      await registra({ tipo: "nuovo_asset", ms, dati });
      await registra({ tipo: "verifica", ms, post: S.post });
      await salvaNota(ms, $("#a-nota").value);
      chiudiSheet(); render(); toast("Asset aggiunto"); riprendiScanner();
    });
  S.mostraDescNuovo = collegaProduttoreModello("#a-pr", "#a-m", "#a-t");
  if (copiaDa) copiaDatiAsset(copiaDa);
}
// riempie il modulo Nuovo asset con i dati di un asset esistente (mai codice ART e seriale, che sono unici)
function copiaDatiAsset(ms) {
  const n = S.nodi.get(ms);
  if (!n) return;
  $("#a-t").value = n.t || "";
  $("#a-m").value = n.m || "";
  $("#a-pr").value = n.pr || "";
  const sel = $("#a-cls");
  if (n.cls && ![...sel.options].some((o) => o.value === n.cls)) sel.insertAdjacentHTML("beforeend", `<option>${esc(n.cls)}</option>`);
  if (n.cls) sel.value = n.cls;
  $("#a-copia-res").innerHTML = "";
  $("#a-copia-q").value = "";
  if (S.mostraDescNuovo) setTimeout(S.mostraDescNuovo, 0);
  $("#a-copia-info").innerHTML = `Dati copiati da <b class="code">${esc(n.art || "—")}</b> ${esc(n.t)}. Inserisci codice ART e seriale del nuovo oggetto.`;
  setTimeout(() => $("#a-art")?.focus(), 80);
}
function risultatiCopia() {
  const k = $("#a-copia-q").value.trim().toLowerCase();
  const box = $("#a-copia-res");
  if (k.length < 2) { box.innerHTML = ""; return; }
  const out = [];
  for (const n of S.nodi.values()) {
    if (isPost(n) || isStruttura(n) || n.st === "Cancellato") continue;
    if (![n.art, n.t, n.m, n.pr].filter(Boolean).join(" ").toLowerCase().includes(k)) continue;
    out.push(n);
    if (out.length >= 15) break;
  }
  box.innerHTML = out.map((n) => `<button class="item" data-act="copia:${esc(n.ms)}">
      <span class="t"><span class="code">${esc(n.art || "—")}</span> ${esc(n.t)}</span>
      <span class="sub">${esc([n.cls, n.pr, n.m].filter(Boolean).join(" · "))}</span></button>`).join("") || `<p class="muted">Nessun asset trovato.</p>`;
}

/* ---------- viste ---------- */
function apriPostazione(ms) {
  S.post = ms;
  if (isPost(S.nodi.get(ms))) { S.conf.ultima = ms; idb.set("conf", S.conf); }
  S.view = "post"; render(); ultimoLetto("Postazione " + etichetta(ms));
  window.scrollTo(0, 0);
}
function contaPostazioni() {
  let tot = 0, ok = 0;
  for (const n of S.nodi.values()) if (isPost(n) && !(S.figli.get(n.ms) || []).some((c) => isPost(S.nodi.get(c)))) { tot++; if (S.postOk.has(n.ms) && !daRiverificare(n.ms)) ok++; }
  return { tot, ok };
}

function render() {
  const app = $("#app");
  const cur = $("#cur-post");
  if (S.post && S.nodi.get(S.post)) { cur.hidden = false; cur.textContent = etichetta(S.post); } else cur.hidden = true;
  $("#fab-scan").hidden = !S.dati || S.view === "mod";
  // Indietro nell'intestazione fissa: sempre a portata senza scorrere fino in fondo alla pagina
  const back = $("#btn-back");
  back.hidden = !S.dati || !["post", "cerca", "mod", "albero"].includes(S.view) || (S.view === "post" && !S.post);
  back.title = S.view === "post" && S.daAlbero ? "Torna all'albero" : "Torna alla home";
  if (!S.dati) return renderVuoto(app);
  if (S.view === "post" && S.post) return renderPost(app);
  if (S.view === "cerca") return renderCerca(app);
  if (S.view === "mod") return renderMod(app);
  if (S.view === "albero") return renderAlbero(app);
  return renderHome(app);
}

/* ---------- aggiornamenti ---------- */
async function cercaAggiornamenti(manuale) {
  try {
    const r = await fetch("version.json?t=" + Date.now(), { cache: "no-store" });
    const v = await r.json();
    if (Number(v.versione) > APP_VERSIONE.numero) {
      S.nuovaVersione = v;
      if (manuale) toast("Disponibile la versione " + v.versione);
    } else {
      S.nuovaVersione = null;
      if (manuale) toast("L'app è già aggiornata: versione " + APP_VERSIONE.numero + ", non serve fare altro");
    }
    render();
  } catch (_) {
    if (manuale) toast("Nessuna connessione: non riesco a controllare gli aggiornamenti", true);
  }
}
async function aggiornaOra() {
  toast("Aggiornamento in corso…");
  // si butta solo la copia del programma: dati importati e modifiche (IndexedDB) restano
  try { const regs = (await navigator.serviceWorker?.getRegistrations?.()) || []; await Promise.all(regs.map((r) => r.unregister())); } catch (_) {}
  try { const k = await caches.keys(); await Promise.all(k.map((x) => caches.delete(x))); } catch (_) {}
  location.replace(location.pathname + "?aggiorna=" + Date.now());
}
function bloccoVersione() {
  const nuova = S.nuovaVersione
    ? `<div class="panel" style="border-color:var(--accent)"><p><b>È disponibile la versione ${esc(S.nuovaVersione.versione)}</b> (${esc(S.nuovaVersione.data || "")}). Dati e modifiche restano sul telefono.</p>
       <button class="btn primary block" data-act="aggiorna-ora">Aggiorna ora</button></div>` : "";
  return nuova;
}

/* ---------- installazione ---------- */
let promptInstall = null;
const installata = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); promptInstall = e; render(); });
window.addEventListener("appinstalled", () => { promptInstall = null; toast("App installata"); render(); });
function bloccoInstalla() {
  if (installata()) return "";
  if (promptInstall) return `<button class="btn primary block" data-act="installa">Installa l'app sul telefono</button>`;
  if (isIOS()) return `<p class="muted">Per installarla su iPhone: tocca <b>Condividi</b> in Safari, poi <b>Aggiungi alla schermata Home</b>.</p>`;
  return `<p class="muted">Per installarla: menu ⋮ del browser → <b>Installa app</b> (o <b>Aggiungi a schermata Home</b>).</p>`;
}

function renderVuoto(app) {
  app.innerHTML = `
    ${bloccoVersione()}
    ${bloccoInstalla() ? `<div class="panel">${bloccoInstalla()}</div>` : ""}
    <h1>Carica i dati MAINSIM</h1>
    <div class="panel">
      ${S.inAttesa ? `<p class="nota"><b>File modifiche in attesa:</b> ${esc(S.inAttesa.nomeFile || "")} (${S.inAttesa.d.modifiche.length} modifiche${S.inAttesa.d.operatore ? " di " + esc(S.inAttesa.d.operatore) : ""}). Le modifiche contengono solo i cambiamenti, non l'elenco degli asset: importa prima il file dati, poi te le propongo da unire.</p>` : ""}
      <p>Importa il file <span class="code">dati_censimento_AAAAMMGG.json</span> preparato dall'export ASSET di MAINSIM, oppure un <span class="code">censimento_completo_….json</span> esportato da un collega (dati e modifiche insieme). I dati restano solo su questo telefono.</p>
      <label><span>Il tuo nome (compare nelle modifiche esportate)</span><input id="h-op" value="${esc(S.conf.operatore || "")}" placeholder="es. M. Di Mario"></label>
      <button class="btn primary block" data-act="importa">Importa file dati</button>
    </div>
    ${pieVersione()}`;
}
function pieVersione() {
  // il pulsante "Aggiorna ora" compare anche qui, accanto a "Cerca aggiornamenti", non solo in cima alla pagina
  return `<div class="row"><span class="muted grow">Versione ${APP_VERSIONE.numero} – ${esc(APP_VERSIONE.data)}</span>
    ${S.nuovaVersione ? `<button class="btn small primary" data-act="aggiorna-ora">Aggiorna ora alla v${esc(S.nuovaVersione.versione)}</button>` : `<button class="btn small" data-act="aggiornamenti">Cerca aggiornamenti</button>`}</div>`;
}

function renderHome(app) {
  const p = contaPostazioni();
  const sp = S.mod.filter((m) => m.tipo === "sposta").length;
  const nuovi = S.mod.filter((m) => m.tipo === "nuovo_asset" || m.tipo === "nuova_postazione").length;
  app.innerHTML = `
    ${bloccoVersione()}
    <div class="stats">
      <div class="stat"><b>${p.ok}/${p.tot}</b><span>postazioni verificate</span></div>
      <div class="stat"><b>${S.verificati.size}</b><span>asset verificati</span></div>
      <div class="stat"><b>${sp + nuovi}</b><span>spostati / nuovi</span></div>
    </div>
    <div class="panel">
      <p>Scansiona il codice di una <b>postazione</b> per aprirla, poi i codici <b>ART</b> o i <b>seriali</b> degli asset che trovi lì. Se un asset risulta altrove, l'app chiede se spostarlo.</p>
      <div class="row">
        <button class="btn primary grow" data-act="scan">Scansiona</button>
        <button class="btn grow" data-act="cerca">Cerca postazione</button>
      </div>
      <button class="btn" data-act="albero">Albero postazioni${nuovi ? ` (${nuovi} nuovi)` : ""}</button>
      ${S.conf.ultima && S.nodi.get(S.conf.ultima) ? `<button class="btn" data-act="ultima">Riapri ${esc(etichetta(S.conf.ultima))}</button>` : ""}
      <button class="btn" data-act="nuova-post">Nuova postazione</button>
    </div>
    ${pannelloSospesi()}
    ${pannelloAnomalie()}
    <div class="panel">
      <h2>Dati e modifiche</h2>
      <p class="muted">Fonte: ${esc(S.dati.fonte)} · generato ${esc(String(S.dati.generato || "").replace("T", " "))} · ${S.dati.nodi.length} asset</p>
      <label><span>Operatore</span><input id="h-op" value="${esc(S.conf.operatore || "")}"></label>
      <div class="row">
        <button class="btn grow" data-act="mod">Modifiche (${S.mod.length})</button>
        <button class="btn grow" data-act="esporta-menu">Esporta…</button>
      </div>
      <button class="btn small" data-act="importa">Importa un nuovo file dati</button>
      ${bloccoInstalla()}
    </div>
    ${pieVersione()}`;
}

S.aperti = new Set();
// Elenco degli spostamenti in "da assegnare" in attesa di approvazione (vedi calcolaSospesi)
function pannelloSospesi(soloPost) {
  const L = (S.sospesi || []).filter((x) => !soloPost || x.prima.a === soloPost);
  if (!L.length) return "";
  const ora_ = (ts) => new Date(ts).toLocaleString("it-IT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `<div class="panel" id="sospesi">
    <h2>Spostamenti da verificare (${L.length})</h2>
    <p class="muted">Tolti e messi "da assegnare" dopo che un collega li aveva messi in una postazione. Finché non approvi restano nella postazione.</p>
    <div class="list">${L.map(({ e, prima }) => `<div class="item s-move">
      <span class="t">${esc(etichetta(e.ms))}</span>
      <span class="sub">${esc(prima.op || "?")} ${esc(ora_(prima.ts))} → ${esc(etichetta(prima.a))}<br>${esc(e.op || "?")} ${esc(ora_(e.ts))} → ${esc(S.nodi.get(e.a)?.t || "da assegnare")}${e.nota ? " · " + esc(e.nota) : ""}</span>
      <span class="row"><button class="btn small" data-sosp-ok="${esc(e.id)}">Approva: da assegnare</button><button class="btn small" data-sosp-no="${esc(e.id)}">Scarta: resta in ${esc(S.nodi.get(prima.a)?.art || "postazione")}</button></span>
    </div>`).join("")}</div>
  </div>`;
}
function pannelloAnomalie() {
  const A = anomalie();
  const chiavi = new Set(A.map((a) => a.k));
  const risolte = [...(S._anomBase || [])].filter((k) => !chiavi.has(k)).length;
  const attive = A.filter((a) => !S.rinviate.has(a.k));
  const rinviate = A.filter((a) => S.rinviate.has(a.k));
  const riga = (a, rinv) => {
    const dove = a.ms.length === 1 ? percorso(a.ms[0]) : "";
    return `<div class="item">
      <span class="t">${esc(a.t)}</span>
      <span class="row">${a.ms.slice(0, 3).map((ms) => `<button class="btn small" data-anom-apri="${esc(ms)}">Apri${a.ms.length > 1 ? " " + esc(S.nodi.get(ms)?.art || "") : ""}</button>`).join("")}
        ${rinv ? `<button class="btn small" data-anom-riprendi="${esc(a.k)}">Riprendi</button>` : `<button class="btn small" data-anom-rinvia="${esc(a.k)}">Rinvia</button>`}</span>
      ${dove ? `<span class="sub">${esc(dove)}</span>` : ""}</div>`;
  };
  const blocco = (id, titolo, L, aiuto, rinv) => {
    if (!L.length) return "";
    const aperto = S.aperti.has(id);
    return `<button class="item${rinv ? "" : " s-move"}" data-gruppo="${esc(id)}"><span class="t">${esc(titolo)}</span><span class="pill${rinv ? "" : " move"}">${L.length}</span>
      ${aperto && aiuto ? `<span class="sub">${esc(aiuto)}</span>` : ""}</button>
      ${aperto ? `<div class="list">${L.slice(0, 60).map((a) => riga(a, rinv)).join("")}${L.length > 60 ? `<p class="muted">… e altre ${L.length - 60}</p>` : ""}</div>` : ""}`;
  };
  return `<div class="panel">
    <h2>Anomalie MAINSIM (${attive.length})</h2>
    <p class="muted">Calcolate dai dati caricati. Risolte con l'app: <b>${risolte}</b>${rinviate.length ? ` · rinviate: <b>${rinviate.length}</b>` : ""}. Tocca un gruppo per vedere l'elenco.</p>
    <div class="list">
      ${GRUPPI_ANOM.map(([g, titolo, aiuto]) => blocco(g, titolo, attive.filter((a) => a.g === g), aiuto, false)).join("")}
      ${blocco("__rinviate", "Rinviate", rinviate, "", true)}
    </div>
    ${attive.length ? "" : `<p class="pill ok">Nessuna anomalia aperta</p>`}
  </div>`;
}
function apriAnomalia(ms) {
  const n = S.nodi.get(ms);
  if (!n) return;
  if (isPost(n)) return apriPostazione(ms);
  const p = postazioneDi(ms);
  if (p) { apriPostazione(p); return schedaAsset(ms); }
  schedaAsset(ms, "Non è in nessuna postazione: apri la postazione dove si trova e scansionalo per spostarlo lì.");
}

function renderPost(app) {
  const p = S.nodi.get(S.post);
  const L = attesi(S.post);
  const arrivati = S.mod.filter((m) => m.tipo === "sposta" && m.a === S.post).map((m) => m.ms);
  const ok = L.filter((x) => statoAsset(x.ms, S.post) === "ok").length;
  const miss = L.filter((x) => statoAsset(x.ms, S.post) === "miss").length;
  const daFare = L.length - ok - miss;
  const strutt = isStruttura(p);   // sede, reparto, linea o categoria aperta dall'albero
  app.innerHTML = `
    <div>
      <p class="muted">${esc(percorso(S.post))}</p>
      <h1>${strutt ? (p.art ? `<span class="code">${esc(p.art)}</span> ` : "") : `<span class="code">${esc(p.art || "senza codice")}</span> `}${esc(p.t)}</h1>
      <p class="row" style="margin-top:6px">
        ${strutt ? `<span class="pill">${esc(p.cls)}</span>` : ""}
        ${daRiverificare(S.post) ? `<span class="pill anom">Da riverificare</span>` : S.postOk.has(S.post) ? `<span class="pill ok">Postazione verificata</span>` : ""}
        ${p.nuovo ? `<span class="pill new">Nuova · da creare</span>` : ""}
        <span class="pill ok">${ok} approvati</span><span class="pill miss">${miss} mancanti</span><span class="pill">${daFare} da verificare</span>
      </p>
      ${boxRiverifica(S.post)}
      ${boxAnomalie(S.post)}
      ${S.note.get(S.post) ? `<p class="nota" style="margin-top:8px"><b>Nota postazione:</b> ${esc(S.note.get(S.post))}</p>` : ""}
    </div>
    <form class="row" id="k-form">
      <input id="k-in" class="grow" autocomplete="off" autocapitalize="characters" placeholder="Scrivi o leggi con pistola: codice ART o seriale">
      <button class="btn" type="submit">OK</button>
    </form>
    <div class="list">
      ${L.length ? L.map((x) => rigaAsset(x.ms, x.liv, arrivati.includes(x.ms))).join("") : `<p class="muted">Nessun asset registrato in MAINSIM ${strutt ? "direttamente in questa " + esc(String(p.cls).toLowerCase()) + " (quelli nelle postazioni si vedono aprendo la postazione)" : "sotto questa postazione"}.</p>`}
    </div>
    ${pannelloSospesi(S.post)}
    ${(() => {
      const tolti = S.mod.filter((m) => m.tipo === "sposta" && m.daAssegnare && m.post === S.post);
      return tolti.length ? `<details class="sez" data-sez="tolti"${sezChiusa("tolti") ? "" : " open"}><summary><h2>Tolti e messi da assegnare (${tolti.length})</h2></summary><div class="list">${tolti.map((m) =>
        `<div class="item s-move"><span class="t">${esc(etichetta(m.ms))}</span><button class="btn small" data-undo="${esc(m.id)}">Annulla</button>
         <span class="sub">In ${esc(percorso(m.a) ? percorso(m.a) + " › " : "")}${esc(S.nodi.get(m.a)?.t || "")}${m.nota ? " · " + esc(m.nota) : ""}</span></div>`).join("")}</div></details>` : "";
    })()}
    ${(() => {
      const dism = S.mod.filter((m) => m.tipo === "dismissione" && m.post === S.post);
      return dism.length ? `<details class="sez" data-sez="dismessi"${sezChiusa("dismessi") ? "" : " open"}><summary><h2>Dismessi da questa postazione (${dism.length})</h2></summary><div class="list">${dism.map((m) =>
        `<div class="item s-miss"><span class="t">${esc(etichetta(m.ms))}</span><button class="btn small" data-undo="${esc(m.id)}">Annulla</button>
         <span class="sub">Spostato in ${esc(m.a ? etichetta(m.a) : "—")}${m.nota ? " · " + esc(m.nota) : ""}</span></div>`).join("")}</div></details>` : "";
    })()}
    <div class="actions" style="display:grid;gap:8px">
      ${strutt ? "" : `<button class="btn" data-act="mod-post">Modifica codice / nome / note postazione</button>`}
      <button class="btn" data-act="aggiungi-esistente">Aggiungi asset già in MAINSIM</button>
      <button class="btn" data-act="nuovo-asset">Aggiungi asset non in MAINSIM</button>
      ${daFare && !strutt ? `<button class="btn danger" data-act="tutti-mancanti">Segna i ${daFare} non verificati come mancanti</button>` : ""}
      ${strutt ? "" : `<button class="btn primary" data-act="post-ok"${S.postOk.has(S.post) && !daRiverificare(S.post) ? " disabled" : ""}>Postazione verificata</button>`}
      ${S.daAlbero ? `<button class="btn" data-act="torna-albero">Torna all'albero</button>` : `<button class="btn" data-act="home">Chiudi ${strutt ? "" : "postazione"}</button>`}
    </div>`;
}
function rigaAsset(ms, liv, arrivato) {
  const n = S.nodi.get(ms);
  const st = statoAsset(ms, S.post);
  const modificato = S.mod.some((m) => m.tipo === "modifica" && m.ms === ms);
  const cls = st === "ok" ? "s-ok" : st === "miss" ? "s-miss" : n.nuovo ? "s-new" : arrivato ? "s-move" : "";
  const pill = st === "ok" ? `<span class="pill ok">✓ Approvato</span>` : st === "miss" ? `<span class="pill miss">✗ Manca</span>`
    : n.nuovo ? `<span class="pill new">Nuovo · da creare</span>` : `<span class="pill">Da verificare</span>`;
  const padre = liv > 0 ? S.nodi.get(n.prt) : null;
  const campo = (etichetta, valore, mono) => `<div><dt>${etichetta}</dt><dd${mono ? ' class="code"' : ""}>${valore ? esc(valore) : '<span class="vuoto">—</span>'}</dd></div>`;
  const dismetti = `<button class="btn small" data-dismetti="${esc(ms)}">Dismetti</button><button class="btn small" data-da-assegnare="${esc(ms)}">Da assegnare</button>`;
  const azioni = st === "ok"
    ? `<button class="btn small" data-annulla-stato="${esc(ms)}">Annulla</button><button class="btn small" data-asset="${esc(ms)}">Modifica</button>`
    : st === "miss"
    ? `<button class="btn small" data-annulla-stato="${esc(ms)}">Annulla</button>${dismetti}<button class="btn small" data-asset="${esc(ms)}">Modifica</button>`
    : `<button class="btn small ok" data-approva="${esc(ms)}">✓ Approva</button><button class="btn small danger" data-manca="${esc(ms)}">✗ Manca</button>${dismetti}<button class="btn small" data-asset="${esc(ms)}">Modifica</button>`;
  return `<div class="asset ${cls}" style="margin-left:${Math.min(liv, 3) * 12}px">
    <div class="asset-testa"><span class="t"><span class="code">${esc(n.art || "—")}</span> ${esc(n.t)}</span>${pill}</div>
    ${pillAnomalie(ms) ? `<p class="row">${pillAnomalie(ms)}</p>` : ""}
    ${padre ? `<p class="muted">dentro ${esc(padre.art || padre.t)}</p>` : ""}
    <dl class="dati">
      ${campo("Produttore", n.pr)}
      ${campo("Modello", n.m, true)}
      ${campo("Seriale", n.s, true)}
      ${campo("Stato", n.st)}
      ${campo("Classe", n.cls)}
    </dl>
    ${S.note.get(ms) ? `<p class="nota"><b>Nota:</b> ${esc(S.note.get(ms))}</p>` : ""}
    ${arrivato || modificato ? `<p class="muted">${[arrivato ? "Spostato qui" : "", modificato ? "Dati corretti in questo giro" : ""].filter(Boolean).join(" · ")}</p>` : ""}
    <div class="asset-azioni">${azioni}</div>
  </div>`;
}

function renderCerca(app) {
  app.innerHTML = `
    <div class="row"><h1 class="grow">Cerca</h1><button class="btn" data-act="home">Indietro</button></div>
    <input id="c-q" value="${esc(S.cerca)}" placeholder="Codice, nome postazione, linea o asset">
    <div class="list" id="c-res"></div>`;
  risultatiCerca();
  $("#c-q").focus();
}
function risultatiCerca() {
  const k = S.cerca.toLowerCase().trim();
  const out = [];
  for (const n of S.nodi.values()) {
    if (out.length >= 80) break;
    const testo = ((n.art || "") + " " + (n.t || "") + " " + (n.s || "")).toLowerCase();
    if (k ? testo.includes(k) || (isPost(n) && percorso(n.ms).toLowerCase().includes(k)) : isPost(n)) {
      if (!k && (S.figli.get(n.ms) || []).some((c) => isPost(S.nodi.get(c)))) continue;
      out.push(n);
    }
  }
  out.sort((a, b) => (isPost(b) - isPost(a)) || percorso(a.ms).localeCompare(percorso(b.ms), "it") || String(a.art).localeCompare(String(b.art)));
  $("#c-res").innerHTML = out.map((n) => `<button class="item ${S.postOk.has(n.ms) ? "s-ok" : ""}" data-${isPost(n) ? "post" : "asset"}="${esc(n.ms)}">
      <span class="t"><span class="code">${esc(n.art || "—")}</span> ${esc(n.t)}</span>${isPost(n) ? `<span class="pill${daRiverificare(n.ms) ? " anom" : S.postOk.has(n.ms) ? " ok" : ""}">${daRiverificare(n.ms) ? "Da riverificare" : S.postOk.has(n.ms) ? "Verificata" : "Postazione"}</span>` : ""}${n.nuovo ? `<span class="pill new">Nuovo · da creare</span>` : ""}
      <span class="sub">${esc(percorso(n.ms))}</span></button>`).join("") || `<p class="muted">Nessun risultato per "${esc(S.cerca.trim())}".</p>
      <div class="row"><button class="btn grow" data-act="cerca-pulisci">Cancella ricerca</button><button class="btn grow" data-act="home">Indietro</button></div>`;
}

/* ---------- albero postazioni ----------
   Tutta la gerarchia MAINSIM, dalla sede all'ultimo PN, con lo stato attuale (dati + modifiche).
   I nodi creati con l'app (nuovo: true, non presenti nel file importato) sono marcati "Nuovo · da creare". */
S.alberoAperti = null;   // Set dei ms aperti; null = solo le radici
S.alberoFiltro = "";   // "" | "nuovi" | "anom"
function radiciAlbero() {
  return [...S.nodi.values()].filter((n) => !n.prt || !S.nodi.has(n.prt)).map((n) => n.ms);
}
function figliOrdinati(ms) {
  const peso = (n) => (isStruttura(n) ? 0 : isPost(n) ? 1 : (S.figli.get(n.ms) || []).length ? 2 : 3);
  return (S.figli.get(ms) || []).map((c) => S.nodi.get(c)).filter(Boolean)
    .sort((a, b) => peso(a) - peso(b) || String(a.art || "~").localeCompare(String(b.art || "~"), "it", { numeric: true }) || String(a.t).localeCompare(String(b.t), "it"))
    .map((n) => n.ms);
}
function contiAlbero() {
  // per ogni nodo: quanti discendenti, quanti nuovi e quanti con anomalie nel ramo
  const AN = anomaliePerNodo();
  const tot = new Map(), nuovi = new Map(), anom = new Map(), visti = new Set();
  const visita = (ms) => {
    if (tot.has(ms)) return;
    if (visti.has(ms)) { tot.set(ms, 0); nuovi.set(ms, 0); anom.set(ms, 0); return; }   // protezione da cicli
    visti.add(ms);
    let t = 0, nu = 0, an = 0;
    for (const c of S.figli.get(ms) || []) { visita(c); t += 1 + tot.get(c); nu += (S.nodi.get(c)?.nuovo ? 1 : 0) + nuovi.get(c); an += (AN.has(c) ? 1 : 0) + anom.get(c); }
    tot.set(ms, t); nuovi.set(ms, nu); anom.set(ms, an);
  };
  for (const ms of S.nodi.keys()) visita(ms);
  return { tot, nuovi, anom };
}
function apriRamiNuovi() { apriRamiFiltro("nuovi"); }
function apriRamiFiltro(f) {
  const AN = anomaliePerNodo();
  S.alberoAperti = new Set(); S.alberoLiv = undefined;
  for (const n of S.nodi.values()) if (f === "anom" ? AN.has(n.ms) : n.nuovo) { let p = n.prt, g = 0; while (p && g++ < 40) { S.alberoAperti.add(p); p = S.nodi.get(p)?.prt; } }
}
/* Apertura per livelli: livello L = si vedono i nodi fino alla profondità L (radici = 0). */
function profonditaAlbero() {
  const d = new Map();
  const vis = (ms, l) => { if (d.has(ms)) return; d.set(ms, l); for (const c of S.figli.get(ms) || []) vis(c, l + 1); };
  for (const r of radiciAlbero()) vis(r, 0);
  return d;
}
function apriFinoA(L) {
  const d = profonditaAlbero();
  S.alberoLiv = L;
  S.alberoAperti = new Set([...d].filter(([ms, l]) => l < L && (S.figli.get(ms) || []).length).map(([ms]) => ms));
}
function livelloAttuale() {
  // livello raggiunto con le aperture fatte a mano: il nodo aperto più profondo + 1
  const d = profonditaAlbero(); let L = 0;
  for (const ms of S.alberoAperti || []) if (d.has(ms)) L = Math.max(L, d.get(ms) + 1);
  return L;
}
function apriFinoPostazioni() {
  // apre sedi, reparti, linee e categorie fino a mostrare le postazioni, chiuse
  S.alberoLiv = "post";
  S.alberoAperti = new Set();
  // una postazione dentro un'altra postazione resta nascosta: la postazione esterna non si apre
  for (const n of S.nodi.values()) if (isPost(n)) { let p = n.prt, g = 0; while (p && g++ < 40) { if (!isPost(S.nodi.get(p))) S.alberoAperti.add(p); p = S.nodi.get(p)?.prt; } }
}
function livelliAlbero() {
  // per ogni profondità la classe più frequente, per dare un nome ai livelli
  const d = profonditaAlbero(), cl = [];
  for (const [ms, l] of d) { (cl[l] = cl[l] || new Map()); const c = S.nodi.get(ms)?.cls || "—"; cl[l].set(c, (cl[l].get(c) || 0) + 1); }
  return cl.map((m) => [...m].sort((a, b) => b[1] - a[1])[0][0]);
}
function renderAlbero(app) {
  const { tot, nuovi, anom } = contiAlbero();
  const AN = anomaliePerNodo();
  const totAnom = AN.size;
  const F = S.alberoFiltro;
  const segnato = (ms) => (F === "nuovi" ? S.nodi.get(ms).nuovo || nuovi.get(ms) : F === "anom" ? AN.has(ms) || anom.get(ms) : true);
  const spostati = new Set(S.mod.filter((m) => m.tipo === "sposta").map((m) => m.ms));
  const totNuovi = [...S.nodi.values()].filter((n) => n.nuovo).length;
  if (!S.alberoAperti) { S.alberoAperti = new Set(radiciAlbero()); S.alberoLiv = 1; }
  const LIV = livelliAlbero();
  const L = typeof S.alberoLiv === "number" ? S.alberoLiv : livelloAttuale();
  const righe = [];
  const riga = (ms, liv) => {
    const n = S.nodi.get(ms);
    if (!segnato(ms)) return;
    const haFigli = (S.figli.get(ms) || []).length > 0;
    const aperto = haFigli && S.alberoAperti.has(ms);
    const cls = n.nuovo ? " n-new" : AN.has(ms) ? " n-anom" : spostati.has(ms) ? " n-move" : "";
    const off = n.st === "Dismesso" || n.st === "Cancellato" ? " n-off" : "";
    const apri = isPost(n) || isStruttura(n) ? `data-post="${esc(ms)}"` : !n.art && haFigli ? `data-albero="${esc(ms)}"` : `data-asset="${esc(ms)}"`;
    const sub = [n.cls, haFigli ? `${tot.get(ms)} sotto` : "", n.st && n.st !== "In servizio" ? n.st : ""].filter(Boolean).join(" · ");
    righe.push(`<div class="nodo${cls}${off}" style="margin-left:${Math.min(liv, 8) * 12}px">
      <button class="nodo-freccia${haFigli ? "" : " vuota"}" ${haFigli ? `data-albero="${esc(ms)}"` : "tabindex=-1"} aria-label="${aperto ? "Chiudi" : "Apri"}">${aperto ? "▾" : "▸"}</button>
      <button class="nodo-t" ${apri}><span class="t">${n.art ? `<span class="code">${esc(n.art)}</span> ` : ""}${esc(n.t || "(senza nome)")}</span><span class="sub">${esc(sub)}</span></button>
      ${n.nuovo ? `<span class="pill new">Nuovo · da creare</span>` : !aperto && nuovi.get(ms) ? `<span class="pill new">${nuovi.get(ms)} nuovi</span>` : ""}
      ${pillAnomalie(ms) || (!aperto && anom.get(ms) ? `<span class="pill anom">⚠ ${anom.get(ms)}</span>` : "")}
      ${!n.nuovo && spostati.has(ms) ? `<span class="pill move">Spostato</span>` : ""}
      ${isPost(n) && S.postOk.has(ms) ? (daRiverificare(ms) ? `<span class="pill anom">⟳ riverificare</span>` : `<span class="pill ok">✓</span>`) : ""}
    </div>`);
    if (aperto) for (const c of figliOrdinati(ms)) riga(c, liv + 1);   // anche col filtro attivo i rami si aprono/chiudono a mano
  };
  for (const r of radiciAlbero().sort((a, b) => ((S.nodi.get(b).cls === "Sede") - (S.nodi.get(a).cls === "Sede")) || String(S.nodi.get(a).t).localeCompare(String(S.nodi.get(b).t), "it"))) riga(r, 0);
  app.innerHTML = `
    <div class="row"><h1 class="grow">Albero postazioni</h1><button class="btn" data-act="home">Indietro</button></div>
    <div class="legenda"><span class="pill new">Nuovo · da creare</span> creato con l'app, non era nel file importato (${totNuovi})
      <span class="pill anom">⚠</span> anomalia MAINSIM (${totAnom})
      <span class="pill move">Spostato</span> <span class="pill ok">✓</span> postazione verificata<br>
      Tocca ▸ per aprire il ramo; tocca il nome di una postazione, reparto o categoria per entrarci e aggiungere asset.</div>
    <div class="row">
      <button class="btn grow${F === "nuovi" ? " primary" : ""}" data-act="albero-nuovi"${totNuovi ? "" : " disabled"}>${F === "nuovi" ? "Mostra tutto" : `Solo i nuovi (${totNuovi})`}</button>
      <button class="btn grow${F === "anom" ? " primary" : ""}" data-act="albero-anom"${totAnom ? "" : " disabled"}>${F === "anom" ? "Mostra tutto" : `Solo anomalie (${totAnom})`}</button>
      ${S.alberoAperti.size ? `<button class="btn grow" data-act="albero-chiudi">Chiudi tutto</button>` : `<button class="btn grow" data-act="albero-apri">Apri tutto</button>`}
    </div>
    <div class="row livelli">
      <button class="btn" data-act="liv-meno"${L === 0 ? " disabled" : ""} aria-label="Un livello in meno">− Livello</button>
      <select id="liv-sel" class="grow" aria-label="Apri fino a">
        <option value=""${S.alberoLiv === undefined || S.alberoLiv === null ? " selected" : ""} disabled>Apri fino a…</option>
        <option value="post"${S.alberoLiv === "post" ? " selected" : ""}>Fino alle postazioni</option>
        ${LIV.map((c, l) => l ? `<option value="${l}"${S.alberoLiv === l ? " selected" : ""}>Livello ${l} · ${esc(c)}</option>` : "").join("")}
      </select>
      <button class="btn" data-act="liv-piu"${L >= LIV.length - 1 ? " disabled" : ""} aria-label="Un livello in più">+ Livello</button>
    </div>
    <div class="albero" id="albero">${righe.join("") || `<p class="muted">Nessun nodo.</p>`}</div>`;
}

const NOMI_MOD = { verifica: "Verificato", mancante: "Mancante", sposta: "Spostato", modifica: "Modificato", nuovo_asset: "Nuovo asset", nuova_postazione: "Nuova postazione", postazione_verificata: "Postazione verificata", anomalia_rinviata: "Anomalia rinviata", dismissione: "Dismesso", nota: "Nota", conferma_spostamento: "Spostamento approvato", scarta_spostamento: "Spostamento scartato" };
// Approvazioni e correzioni dati dello stesso asset diventano una sola voce (con doppia indicazione se ci sono entrambe)
function listaModifiche() {
  const gruppi = new Map(), out = [];
  for (const m of S.mod) {
    if ((m.tipo === "verifica" || m.tipo === "modifica") && m.ms) {
      let g = gruppi.get(m.ms);
      if (!g) { g = { gruppo: true, ms: m.ms, ver: [], mod: [] }; gruppi.set(m.ms, g); out.push(g); }
      (m.tipo === "verifica" ? g.ver : g.mod).push(m);
      g.ts = m.ts; g.op = m.op;
    } else out.push(m);
  }
  return out.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
}
function vocePerAsset(g) {
  const campi = {};
  for (const m of g.mod) for (const [k, v] of Object.entries(m.campi || {})) { if (!(k in campi)) campi[k] = { da: m.prima?.[k] || "" }; campi[k].a = v; }
  const v = g.ver[g.ver.length - 1];
  const righe = [];
  if (v) righe.push("Approvato in " + etichetta(v.post));
  const NOMI = { art: "Codice", t: "Descrizione", s: "Seriale", m: "Modello", pr: "Produttore", st: "Stato", cls: "Classe" };
  if (g.mod.length) righe.push(Object.entries(campi).map(([k, x]) => `${NOMI[k] || k} "${x.da}" → "${x.a}"`).join(", "));
  const pulsanti = v && g.mod.length
    ? `<button class="btn small" data-undo="${esc(g.ver.map((m) => m.id).join(","))}">Annulla approvazione</button><button class="btn small" data-undo="${esc(g.mod.map((m) => m.id).join(","))}">Annulla modifiche</button>`
    : `<button class="btn small" data-undo="${esc(g.ver.concat(g.mod).map((m) => m.id).join(","))}">Annulla</button>`;
  return `<div class="item"><span class="t">${esc(etichetta(g.ms))}</span><span class="row">${v ? `<span class="pill ok">✓ Approvato</span>` : ""}${g.mod.length ? `<span class="pill move">Modificato</span>` : ""}</span>
    <span class="sub">${righe.map(esc).join("<br>")} · ${esc(new Date(g.ts).toLocaleString("it-IT"))}${g.op ? " · " + esc(g.op) : ""}</span><span class="row">${pulsanti}</span></div>`;
}
function menuEsporta() {
  apriSheet(`
    <h1>Esporta</h1>
    <div class="list">
      <button class="item" data-act="solo"><span class="t">Solo modifiche (${S.mod.length})</span><span class="sub">File leggero da mettere nella cartella del progetto per preparare l'import MAINSIM, o da far unire a un collega. Contiene anche gli asset e le postazioni già controllati.</span></button>
      <button class="item" data-act="completo"><span class="t">Completo: dati + modifiche</span><span class="sub">Per un altro telefono: importando solo questo file riparte da dove sei tu (${S.dati.nodi.length} asset e ${S.mod.length} modifiche, circa ${Math.round(JSON.stringify(S.dati).length / 1024)} KB). Contiene dati aziendali.</span></button>
    </div>
    <button class="btn" data-act="chiudi">Annulla</button>`, (act) => {
      chiudiSheet();
      if (act === "solo") esporta();
      else if (act === "completo") esporta(true);
    });
}
function renderMod(app) {
  const L = listaModifiche();
  app.innerHTML = `
    <h1>Modifiche (${S.mod.length})</h1>
    <div class="row">
      <button class="btn primary grow" data-act="esporta-menu">Esporta…</button>
      <button class="btn grow" data-act="importa">Unisci da file</button>
      <button class="btn grow" data-act="home">Indietro</button>
    </div>
    <p class="muted">"Esporta" ti fa scegliere tra il file per l'import MAINSIM e il file completo per un altro telefono. Dopo l'export le modifiche restano sul telefono finché non le svuoti.<br>
    "Unisci da file" riapre un export (tuo o di un collega) e aggiunge le modifiche che qui mancano.</p>
    <div class="list">${L.map((m) => {
      if (m.gruppo) return vocePerAsset(m);
      const det = m.tipo === "sposta" ? `${etichetta(m.ms)} → ${etichetta(m.a)}`
        : m.tipo === "modifica" ? `${etichetta(m.ms)}: ${Object.entries(m.campi).map(([k, v]) => `${k} "${m.prima?.[k] || ""}" → "${v}"`).join(", ")}`
        : m.tipo === "postazione_verificata" ? etichetta(m.post)
        : m.tipo === "anomalia_rinviata" ? m.testo || m.chiave
        : m.tipo === "nota" ? `${etichetta(m.ms)}: ${m.testo ? '"' + m.testo + '"' : "nota cancellata"}`
        : m.tipo === "dismissione" ? `${etichetta(m.ms)} da ${etichetta(m.post)} → ${m.a ? etichetta(m.a) : "stato Dismesso"}${m.nota ? " (" + m.nota + ")" : ""}`
        : m.tipo === "verifica" || m.tipo === "mancante" ? `${etichetta(m.ms)} in ${etichetta(m.post)}`
        : etichetta(m.ms);
      return `<div class="item"><span class="t">${esc(m.daAssegnare ? "Messo da assegnare" : (NOMI_MOD[m.tipo] || m.tipo))}</span><button class="btn small" data-undo="${esc(m.id)}">Annulla</button>
        <span class="sub">${esc(det)} · ${esc(new Date(m.ts).toLocaleString("it-IT"))}${m.op ? " · " + esc(m.op) : ""}</span></div>`;
    }).join("")}</div>
    ${S.mod.length ? `<button class="btn danger" data-act="svuota">Svuota modifiche (dopo l'export)</button>` : ""}`;
}

/* ---------- export / import ---------- */
async function esporta(completo) {
  const nb = S.base ? (S.base.ver || []).length + (S.base.manc || []).length + (S.base.postOk || []).length : 0;
  if (!S.mod.length && !nb && !completo) return toast("Nessuna modifica da esportare", true);
  const d = new Date(), pad = (x) => String(x).padStart(2, "0");
  const nome = `${completo ? "censimento_completo" : "modifiche_censimento"}_${(S.conf.operatore || "operatore").replace(/[^\w]+/g, "_")}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}.json`;
  const corpo = JSON.stringify({ formato: "censimento-mainsim-modifiche/1", fonte: S.dati.fonte, generato_dati: S.dati.generato,
    operatore: S.conf.operatore || "", dispositivo: S.conf.dispositivo, esportato: ora(), modifiche: S.mod, base: S.base || null, ...(completo ? { dati: S.dati } : {}) }, null, completo ? 0 : 1);   // il completo senza rientri: è grande (tutti gli asset)
  const file = new File([corpo], nome, { type: "application/json" });
  try {
    if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: nome }); S.conf.esportato = S.mod.length; idb.set("conf", S.conf); return; }
  } catch (e) { if (e && e.name === "AbortError") return; }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(file); a.download = nome; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
  S.conf.esportato = S.mod.length; idb.set("conf", S.conf);
  toast("File salvato: " + nome);
}
async function importa(file) {
  try {
    const d = JSON.parse(await file.text());
    if (d && d.formato === "censimento-mainsim-modifiche/1" && Array.isArray(d.modifiche)) {
      const completo = d.dati && d.dati.formato === "censimento-mainsim/1" && Array.isArray(d.dati.nodi);
      if (completo && !S.dati) {
        // file completo su un telefono vuoto: dati e modifiche entrano insieme, non c'è niente da unire
        S.dati = d.dati; S._anomBase = null; await idb.set("dati", d.dati);
        S.base = d.base || null; await idb.set("base", S.base);
        S.mod = d.modifiche.filter((m) => m && m.id && m.tipo && m.ts).map((m) => ({ ...m, op: m.op || d.operatore || "" })).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
        await idb.set("mod", S.mod); S.conf.esportato = S.mod.length; idb.set("conf", S.conf);
        S.inAttesa = null; ricostruisci(); aggiornaSync(); S.view = "home"; render();
        return toast("Caricati " + d.dati.nodi.length + " asset e " + S.mod.length + " modifiche di " + (d.operatore || "collega"));
      }
      return proponiUnione(d, file.name);
    }
    if (d.formato !== "censimento-mainsim/1" || !Array.isArray(d.nodi)) throw new Error("formato");
    const carica = async (svuota) => {
      const prima = fotoPostazioni();
      if (svuota) await svuotaModifiche();
      S.dati = d; S._anomBase = null; await idb.set("dati", d);
      const map = rimappaBase(d);
      ricostruisci();
      const riv = confrontaPostazioni(prima, map, d.fonte);
      aggiornaSync(); S.view = "home"; render();
      toast("Caricati " + d.nodi.length + " asset" + (svuota ? ", modifiche svuotate (verifiche mantenute)" : S.mod.length ? ", tenute " + S.mod.length + " modifiche" : "") + (map.size ? " · " + map.size + " nuovi ricollegati" : "") + (riv ? " · " + riv + " postazioni da riverificare" : ""));
      if (S.inAttesa) { const x = S.inAttesa; S.inAttesa = null; proponiUnione(x.d, x.nomeFile); }
    };
    // Nuovo file dati con modifiche sul telefono: di solito le modifiche sono già state importate in MAINSIM
    // e il file viene dal nuovo export. Tenerle le farebbe rigiocare: i nuovi asset comparirebbero doppi.
    if (S.mod.length && S.dati) {
      const tutte = S.conf.esportato === S.mod.length;
      apriSheet(`<h1>Nuovo file dati</h1>
        <p>Sul telefono ci sono <b>${S.mod.length} modifiche</b>. Se le hai già importate in MAINSIM e questo file viene dal nuovo export, svuotale: altrimenti vengono riapplicate e i nuovi asset compaiono doppi. Asset approvati e postazioni verificate restano.</p>
        ${tutte ? "" : `<p class="anom-box"><b>Non hai esportato tutte le modifiche.</b> Se svuoti, quelle non esportate vanno perse: annulla ed esportale prima.</p>`}
        <div class="actions"><button class="btn danger" data-act="si">Svuota e carica</button><button class="btn" data-act="tieni">Tieni le modifiche</button><button class="btn" data-act="no">Annulla</button></div>`, async (a) => {
        chiudiSheet();
        if (a === "si") await carica(true);
        else if (a === "tieni") await carica(false);
        else render();
      });
      return;
    }
    await carica(false);
  } catch (_) { toast("File non valido: serve il dati_censimento_*.json creato da crea_dati.py o un file modifiche_censimento_*.json esportato dall'app", true); }
}

/* ---------- unione di un file modifiche esportato (proprio o di un collega) ----------
   Le modifiche hanno un id univoco: si aggiungono solo quelle che mancano, poi si riordina tutto per orario.
   Lo stato si ricostruisce rigiocando gli eventi: sullo stesso dato vale l'ultima modifica in ordine di tempo. */
const TIPI_STATO = new Set(["sposta", "modifica", "dismissione", "mancante", "verifica"]);
function analizzaUnione(d) {
  const presenti = new Set(S.mod.map((m) => m.id));
  const nuove = d.modifiche.filter((m) => m && m.id && m.tipo && m.ts && !presenti.has(m.id))
    .map((m) => ({ ...m, op: m.op || d.operatore || "" }));
  // asset toccati sia da questo telefono sia dal file, da operatori diversi
  const mie = new Map();
  for (const m of S.mod) if (TIPI_STATO.has(m.tipo) && m.ms) mie.set(m.ms, m.op || S.conf.operatore || "");
  const conflitti = [...new Set(nuove.filter((m) => TIPI_STATO.has(m.tipo) && m.tipo !== "verifica" && mie.has(m.ms) && mie.get(m.ms) !== m.op).map((m) => m.ms))];
  return { nuove, gia: d.modifiche.length - nuove.length, conflitti };
}
// Per ogni asset in conflitto dice prima dell'unione cosa succederà: da decidere qui (resta / da assegnare) o ultima modifica applicata
function nodoUnione(ms, nuove) { return S.nodi.get(ms) || nuove.find((m) => (m.tipo === "nuova_postazione" || m.tipo === "nuovo_asset") && m.ms === ms)?.dati; }
function nomeUnione(ms, nuove) { const n = nodoUnione(ms, nuove); return n ? [n.art, n.t].filter(Boolean).join(" – ") : ms; }
function esitiConflitti(conflitti, nuove, unione, sospesi) {
  const daDecidere = new Set([...sospesi.values()].map((x) => x.e.ms));
  const idSospesi = new Set(sospesi.keys());
  const hm = (ts) => new Date(ts).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
  const nodo = (ms) => S.nodi.get(ms) || nuove.find((m) => (m.tipo === "nuova_postazione" || m.tipo === "nuovo_asset") && m.ms === ms)?.dati;
  const dest = (m) => (nodo(m.a)?.art ? nodo(m.a).art + " – " : "") + (nodo(m.a)?.t || (m.daAssegnare ? "da assegnare" : "?"));
  const cosa = (m) => m.tipo === "sposta" ? "→ " + dest(m) : m.tipo === "dismissione" ? "dismesso" : m.tipo === "mancante" ? "segnato mancante"
    : m.tipo === "modifica" ? Object.entries(m.campi || {}).map(([k, v]) => `${k} "${v}"`).join(", ") : m.tipo;
  const righe = conflitti.map((ms) => {
    const ev = unione.filter((m) => m.ms === ms && TIPI_STATO.has(m.tipo) && m.tipo !== "verifica");
    const storia = ev.map((m) => `${esc(m.op || "?")} ${hm(m.ts)} ${esc(cosa(m))}`).join("<br>");
    const valido = ev.filter((m) => !idSospesi.has(m.id)).pop();
    const esito = daDecidere.has(ms)
      ? `<span class="pill move">Da decidere qui sotto</span>`
      : `<span class="pill ok">Applicato: ${esc(valido ? cosa(valido) : "—")}</span>`;
    return `<div class="item${daDecidere.has(ms) ? " s-move" : ""}"><span class="t">${esc(S.nodi.get(ms) ? etichetta(ms) : [nodo(ms)?.art, nodo(ms)?.t].filter(Boolean).join(" – ") || ms)}</span>${esito}<span class="sub">${storia}</span></div>`;
  });
  const n = conflitti.filter((ms) => daDecidere.has(ms)).length;
  return `${n ? `<p class="muted">Per <b>${n}</b> di questi decidi tu qui sotto, prima di unire. Per gli altri vale l'ultima modifica.</p>` : `<p class="muted">Per tutti vale l'ultima modifica in ordine di tempo.</p>`}
    <div class="list">${righe.join("")}</div>`;
}
function proponiUnione(d, nomeFile) {
  if (!S.dati) {
    // telefono ancora vuoto: il file modifiche resta in attesa e si unisce appena caricato il file dati
    S.inAttesa = { d, nomeFile };
    render(); toast("File modifiche tenuto da parte: ora importa il file dati, poi lo unisco");
    return;
  }
  const { nuove, gia, conflitti } = analizzaUnione(d);
  const nBase = unisciBase(d.base, false);   // controlli già acquisiti nel file che qui mancano
  const fonteDiversa = d.fonte && S.dati.fonte && d.fonte !== S.dati.fonte;
  const ignoti = nuove.filter((m) => m.ms && !String(m.ms).startsWith("N-") && !S.nodi.has(m.ms)).length;
  const quando = d.esportato ? new Date(d.esportato).toLocaleString("it-IT") : "—";
  // per "Sostituisci": modifiche di questo telefono che nel file non ci sono (andrebbero perse)
  const nelFile = new Set(d.modifiche.map((m) => m && m.id));
  const soloQui = S.mod.filter((m) => !nelFile.has(m.id));
  const dopo = d.esportato ? soloQui.filter((m) => m.ts > d.esportato).length : 0;
  // spostamenti in "da assegnare" da decidere PRIMA di unire (regola di calcolaSospesi)
  const unione = S.mod.concat(nuove).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const { sospesi } = calcolaSospesi(unione);
  const daDec = nuove.length ? [...sospesi.values()] : [];
  const scelte = new Map();   // id spostamento -> "ok" (da assegnare) | "no" (resta in postazione)
  const hm = (ts) => new Date(ts).toLocaleString("it-IT", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  const pannelloDecisioni = () => `
      <h2>Decidi prima di unire (${scelte.size}/${daDec.length})</h2>
      <p class="muted">Messi "da assegnare" dopo che un collega li aveva messi in una postazione. Scegli dove devono stare: le scelte vengono unite insieme alle modifiche.</p>
      <div class="row"><button class="btn small grow" data-act="dec-tutti-no">Tutti: restano in postazione</button><button class="btn small grow" data-act="dec-tutti-ok">Tutti: da assegnare</button></div>
      <div class="list">${daDec.map(({ e, prima }) => {
        const sc = scelte.get(e.id), post = nodoUnione(prima.a, nuove);
        return `<div class="item ${sc ? "s-ok" : "s-move"}"><span class="t">${esc(nomeUnione(e.ms, nuove))}</span>
          <span class="sub">${esc(prima.op || "?")} ${esc(hm(prima.ts))} → ${esc(nomeUnione(prima.a, nuove))}<br>${esc(e.op || "?")} ${esc(hm(e.ts))} → da assegnare${e.nota ? " · " + esc(e.nota) : ""}</span>
          <span class="row"><button class="btn small${sc === "no" ? " primary" : ""}" data-act="dec-no:${esc(e.id)}">Resta in ${esc(post?.art || "postazione")}</button><button class="btn small${sc === "ok" ? " primary" : ""}" data-act="dec-ok:${esc(e.id)}">Da assegnare</button></span></div>`;
      }).join("")}</div>`;
  const etichettaUnisci = () => daDec.length && scelte.size < daDec.length ? `Decidi prima ${daDec.length - scelte.size} spostamenti` : `Unisci ${nuove.length} modifiche${nBase ? " e " + nBase + " controlli" : ""}${daDec.length ? " e " + daDec.length + " decisioni" : ""}`;
  const aggiornaDecisioni = () => {
    $("#dec-box").innerHTML = pannelloDecisioni();
    const b = $('#sheet [data-act="unisci"]'); b.textContent = etichettaUnisci(); b.disabled = !(nuove.length || nBase) || scelte.size < daDec.length;
  };
  apriSheet(`
    <h1>Unisci modifiche</h1>
    <p class="muted">${esc(nomeFile || "")}<br>Operatore <b>${esc(d.operatore || "—")}</b> · esportato il ${esc(quando)}</p>
    <div class="panel">
      <p><b>${nuove.length}</b> modifiche nuove da aggiungere · ${gia} già presenti su questo telefono (ignorate)</p>
      ${nBase ? `<p><b>${nBase}</b> controlli già acquisiti (asset approvati o mancanti, postazioni verificate, anomalie rinviate) da aggiungere</p>` : ""}
      ${conflitti.length ? `<p class="pill move" style="white-space:normal">${conflitti.length} asset cambiati sia qui sia nel file: ecco cosa succede a ciascuno</p>
        ${esitiConflitti(conflitti, nuove, unione, sospesi)}` : ""}
      ${fonteDiversa ? `<p class="pill miss" style="white-space:normal">Il file è stato fatto su un altro export MAINSIM (${esc(d.fonte)}; qui: ${esc(S.dati.fonte)}). Alcuni codici potrebbero non corrispondere.</p>` : ""}
      ${ignoti ? `<p class="pill miss" style="white-space:normal">${ignoti} modifiche riguardano asset che non sono nel file dati di questo telefono.</p>` : ""}
    </div>
    ${daDec.length ? `<div class="panel conferma" id="dec-box">${pannelloDecisioni()}</div>` : ""}
    <div class="actions">
      <button class="btn primary" data-act="unisci"${(nuove.length || nBase) && !daDec.length ? "" : " disabled"}>${etichettaUnisci()}</button>
      <button class="btn" data-act="chiudi">Annulla</button>
    </div>
    <div class="panel">
      <h2>Oppure: sostituisci</h2>
      <p class="muted">Usa questo file come elenco pulito, già unito e controllato da un collega: le modifiche di questo telefono diventano esattamente quelle del file (${d.modifiche.length})${d.dati && d.dati.nodi ? `, e anche il file dati viene sostituito con quello contenuto nel file (${d.dati.nodi.length} asset)` : ""}.</p>
      ${soloQui.length ? `<p class="pill miss" style="white-space:normal">${soloQui.length} modifiche di questo telefono non sono nel file e verranno perse${dopo ? ` (${dopo} fatte dopo l'export del file: esportale prima e falle unire)` : ""}.</p>` : `<p class="pill ok">Tutte le modifiche di questo telefono sono già nel file.</p>`}
      <button class="btn${soloQui.length ? " danger" : ""}" data-act="sostituisci">Sostituisci con il file</button>
      <div id="sost-conf" hidden></div>
    </div>`, async (act) => {
      if (act === "chiudi") return chiudiSheet();
      if (act === "sostituisci") {
        if (!soloQui.length) return sostituisci();
        const box = $("#sost-conf");
        box.innerHTML = `<p><b>Confermi?</b> Perdi ${soloQui.length} modifiche fatte qui.</p><div class="row"><button class="btn danger grow" data-act="sost-si">Sì, sostituisci</button><button class="btn grow" data-act="sost-no">No</button></div>`;
        box.hidden = false; box.scrollIntoView({ block: "nearest" });
        return;
      }
      if (act === "sost-no") { $("#sost-conf").hidden = true; return; }
      if (act === "sost-si") return sostituisci();
      if (act.startsWith("dec-")) {
        if (act === "dec-tutti-ok" || act === "dec-tutti-no") daDec.forEach((x) => scelte.set(x.e.id, act === "dec-tutti-ok" ? "ok" : "no"));
        else { const [k, id] = act.split(":"); scelte.set(id, k === "dec-ok" ? "ok" : "no"); }
        return aggiornaDecisioni();
      }
      if (act !== "unisci" || scelte.size < daDec.length) return;
      const decisioni = daDec.map(({ e }) => ({ id: uid(), ts: ora(), op: S.conf.operatore || "", tipo: scelte.get(e.id) === "ok" ? "conferma_spostamento" : "scarta_spostamento", rif: e.id, ms: e.ms }));
      S.mod = S.mod.concat(nuove, decisioni).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      unisciBase(d.base, true);
      await idb.set("mod", S.mod);
      ricostruisci(); aggiornaSync();
      chiudiSheet(); S.view = "home"; S.post = null; render();
      if ((S.sospesi || []).length) {
        toast("Unite " + nuove.length + " modifiche · restano " + S.sospesi.length + " spostamenti da decidere qui sotto");
        const box = $("#sospesi"); if (box) box.scrollIntoView({ block: "start" });
      } else toast("Unite " + nuove.length + " modifiche" + (nBase ? " e " + nBase + " controlli" : "") + " di " + (d.operatore || "file"));
    });
  async function sostituisci() {
    if (d.dati && d.dati.formato === "censimento-mainsim/1" && Array.isArray(d.dati.nodi)) { S.dati = d.dati; S._anomBase = null; await idb.set("dati", d.dati); }
    if ("base" in d) { S.base = d.base || null; await idb.set("base", S.base); }   // i file senza il campo (versioni vecchie) non toccano i controlli
    S.mod = d.modifiche.filter((m) => m && m.id && m.tipo && m.ts).map((m) => ({ ...m, op: m.op || d.operatore || "" }))
      .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    await idb.set("mod", S.mod);
    S.conf.esportato = S.mod.length; idb.set("conf", S.conf);
    ricostruisci(); aggiornaSync();
    chiudiSheet(); S.view = "home"; S.post = null; render();
    toast("Modifiche sostituite con il file di " + (d.operatore || "collega") + " (" + S.mod.length + ")");
  }
}

/* ---------- scanner ---------- */
const SC = { stream: null, timer: null, reader: null, modo: "flusso", campo: null, ultimo: "", ultimoTs: 0, pausa: false, aperto: false };
const FORMATI = ["qr_code", "data_matrix", "code_128", "code_39", "code_93", "ean_13", "ean_8", "itf", "upc_a", "codabar"];

async function apriScanner(titolo, modo = "flusso", campo = null) {
  SC.modo = modo; SC.campo = campo; SC.pausa = false; SC.aperto = true; SC.provataVirtuale = false;
  $("#scan-title").textContent = titolo || "Inquadra il codice";
  $("#scan-last").textContent = "";
  $("#scanner").hidden = false;
  try {
    await avviaFlusso();
  } catch (e) {
    $("#scan-last").textContent = e && e.name === "NotAllowedError" ? "Permesso fotocamera negato: abilitalo nelle impostazioni del browser. Puoi comunque scrivere il codice qui sotto."
      : "Fotocamera non disponibile su questo dispositivo. Scrivi il codice qui sotto o usa una pistola barcode.";
  }
}
function vincoliVideo() {
  const base = { width: { ideal: 1920 }, height: { ideal: 1080 } };
  return S.conf.cameraId ? { ...base, deviceId: { exact: S.conf.cameraId } } : { ...base, facingMode: { ideal: "environment" } };
}
async function avviaFlusso() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("nessuna fotocamera");
  const video = $("#scan-video");
  try {
    SC.stream = await navigator.mediaDevices.getUserMedia({ video: vincoliVideo(), audio: false });
  } catch (e) {
    if (!S.conf.cameraId || e.name === "NotAllowedError") throw e;
    delete S.conf.cameraId; idb.set("conf", S.conf);   // fotocamera scelta non più disponibile: torno a quella posteriore
    SC.stream = await navigator.mediaDevices.getUserMedia({ video: vincoliVideo(), audio: false });
  }
  video.srcObject = SC.stream;
  await video.play();
  if (await preferisciFotocameraVirtuale()) return;   // riavviato con la fotocamera migliore
  await impostaFotocamera();
  const decodifica = await creaDecodificatore();
  $("#scan-info").textContent += " · lettore " + (SC.lettore || "?");
  let occupato = false;
  clearInterval(SC.timer);
  SC.timer = setInterval(async () => {
    if (SC.pausa || occupato || video.readyState < 2 || !video.videoWidth) return;
    occupato = true;
    try { const testo = await decodifica(video); if (testo) letto(testo); } catch (_) {}
    occupato = false;
  }, 180);
}
/* Sugli iPhone con più obiettivi il browser vede anche fotocamere "virtuali" (Triple / Dual Wide) che passano da sole
   all'obiettivo adatto da vicino. Se ci sono e l'utente non ha scelto una fotocamera, si usa quella (una volta per apertura). */
async function preferisciFotocameraVirtuale() {
  if (S.conf.cameraId || SC.provataVirtuale) return false;
  SC.provataVirtuale = true;
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    const pref = devs.find((d) => /tripl/i.test(d.label)) || devs.find((d) => /dual wide|doppia grandangol/i.test(d.label)) || devs.find((d) => /\bdual\b|doppia/i.test(d.label));
    const attuale = SC.stream?.getVideoTracks()[0]?.getSettings?.().deviceId;
    if (!pref || pref.deviceId === attuale) return false;
    S.conf.cameraId = pref.deviceId; S.conf.cameraAuto = true; idb.set("conf", S.conf);
    fermaFlusso();
    await avviaFlusso();
    return true;
  } catch (_) { return false; }
}
function fermaFlusso() {
  clearInterval(SC.fuocoTimer); SC.fuocoTimer = null;
  clearInterval(SC.timer); SC.timer = null;
  if (SC.stream) SC.stream.getTracks().forEach((t) => t.stop());
  SC.stream = null; $("#scan-video").srcObject = null;
}
async function cambiaFotocamera() {
  try {
    const tutte = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    const posteriori = tutte.filter((d) => /back|rear|posterior|retro|environment/i.test(d.label));
    const lista = posteriori.length > 1 ? posteriori : tutte;
    if (lista.length < 2) return toast("C'è una sola fotocamera disponibile");
    const attuale = SC.stream?.getVideoTracks()[0]?.getSettings?.().deviceId;
    const i = lista.findIndex((d) => d.deviceId === attuale);
    const prossima = lista[(i + 1) % lista.length];
    S.conf.cameraId = prossima.deviceId; S.conf.cameraAuto = false; idb.set("conf", S.conf);
    fermaFlusso();
    await avviaFlusso();
    ultimoLetto("Fotocamera: " + (prossima.label || "n. " + ((i + 1) % lista.length + 1)));
  } catch (_) { toast("Impossibile cambiare fotocamera", true); }
}
/* Restituisce una funzione (video) => testo|null.
   Lettore principale: zxing-cpp in WebAssembly (lib/zxing-wasm), robusto e capace di leggere i codici invertiti
   (es. DataMatrix incisi chiari su plastica scura). Su Android prima il BarcodeDetector nativo, che è il più veloce.
   Riserva: ZXing JavaScript. */
async function creaDecodificatore() {
  let nativo = null;
  if ("BarcodeDetector" in window) {
    try {
      const supp = await BarcodeDetector.getSupportedFormats();
      if (supp.includes("qr_code") && supp.includes("data_matrix")) nativo = new BarcodeDetector({ formats: FORMATI.filter((f) => supp.includes(f)) });
    } catch (_) {}
  }
  const wasm = await creaDecodificatoreWasm();
  if (wasm) {
    SC.lettore = nativo ? "nativo + zxing-cpp" : "zxing-cpp";
    let n = 0;
    return async (video) => {
      if (nativo && n++ % 2 === 0) { try { const r = await nativo.detect(video); if (r.length) return r[0].rawValue; } catch (_) {} }
      return wasm(video);
    };
  }
  if (nativo) { SC.lettore = "nativo"; return async (video) => { const r = await nativo.detect(video); return r.length ? r[0].rawValue : null; }; }
  SC.lettore = "zxing-js";
  return creaDecodificatoreJs();
}
async function creaDecodificatoreWasm() {
  if (!window.ZXingWASM) return null;
  try {
    if (!SC.wasmPronto) {
      ZXingWASM.prepareZXingModule({
        overrides: { locateFile: (p, prefix) => (p.endsWith(".wasm") ? new URL("lib/zxing-wasm/zxing_reader.wasm?v=" + APP_VERSIONE.numero, location.href).href : prefix + p) },
        fireImmediately: true,
      });
      SC.wasmPronto = true;
    }
    const opz = { formats: ["DataMatrix", "QRCode", "MicroQRCode", "Code128", "Code39", "Code93", "EAN13", "EAN8", "ITF", "UPCA", "UPCE", "Codabar"], tryHarder: true, tryInvert: true, maxNumberOfSymbols: 1 };
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    // passaggi a rotazione: [larghezza, altezza, pixel massimi]
    //  intera 1280 / intera 800: le etichette a basso contrasto si leggono meglio con l'inquadratura intera
    //  fascia orizzontale a piena risoluzione: codici a barre lineari con barre sottili
    //  zona centrale: codici piccoli
    const PASSI = [[1, 1, 1280], [1, 0.34, 2000], [1, 1, 800], [0.6, 0.6, 1100]];
    let giro = 0;
    // prova di funzionamento: se il modulo non si carica, si passa alla riserva
    canvas.width = canvas.height = 8;
    await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, 8, 8), opz);
    return async (video) => {
      const vw = video.videoWidth, vh = video.videoHeight;
      const [qw, qh, max] = PASSI[giro++ % PASSI.length];
      const cw = Math.round(vw * qw), ch = Math.round(vh * qh);
      const k = Math.min(1, max / Math.max(cw, ch));
      canvas.width = Math.round(cw * k); canvas.height = Math.round(ch * k);
      ctx.drawImage(video, Math.round((vw - cw) / 2), Math.round((vh - ch) / 2), cw, ch, 0, 0, canvas.width, canvas.height);
      const r = await ZXingWASM.readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), opz);
      return r.length && r[0].text ? r[0].text : null;
    };
  } catch (_) {
    return null;
  }
}
function creaDecodificatoreJs() {
  if (!window.ZXing) throw new Error("libreria barcode non caricata");
  const F = ZXing.BarcodeFormat;
  const hints = new Map();
  hints.set(ZXing.DecodeHintType.POSSIBLE_FORMATS, [F.QR_CODE, F.DATA_MATRIX, F.CODE_128, F.CODE_39, F.CODE_93, F.EAN_13, F.EAN_8, F.ITF, F.UPC_A, F.CODABAR]);
  hints.set(ZXing.DecodeHintType.TRY_HARDER, true);
  const reader = new ZXing.MultiFormatReader();
  reader.setHints(hints);
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  // tre passaggi a rotazione: [larghezza, altezza, pixel massimi]
  //  - fascia orizzontale a piena risoluzione: le barre sottili dei codici lineari non vanno ridotte
  //  - zona centrale: codici 2D piccoli
  //  - inquadratura intera, ridotta
  const PASSI = [[1, 0.34, 2200], [0.6, 0.6, 1600], [1, 1, 1280]];
  let giro = 0;
  return async (video) => {
    const vw = video.videoWidth, vh = video.videoHeight;
    const [qw, qh, max] = PASSI[giro++ % PASSI.length];
    const cw = Math.round(vw * qw), ch = Math.round(vh * qh);
    const sx = Math.round((vw - cw) / 2), sy = Math.round((vh - ch) / 2);
    const k = Math.min(1, max / Math.max(cw, ch));
    canvas.width = Math.round(cw * k); canvas.height = Math.round(ch * k);
    ctx.drawImage(video, sx, sy, cw, ch, 0, 0, canvas.width, canvas.height);
    try {
      const bmp = new ZXing.BinaryBitmap(new ZXing.HybridBinarizer(new ZXing.HTMLCanvasElementLuminanceSource(canvas)));
      return reader.decodeWithState(bmp).getText();
    } catch (_) {
      return null;
    } finally {
      reader.reset();
    }
  };
}

/* Torcia, zoom, messa a fuoco e scelta fotocamera: ogni comando compare solo se il telefono lo supporta. */
async function impostaFotocamera() {
  const tr = SC.stream?.getVideoTracks?.()[0];
  const caps = tr?.getCapabilities ? tr.getCapabilities() : {};
  const applica = async (v) => { try { await tr.applyConstraints({ advanced: [v] }); return true; } catch (_) { return false; } };

  if (Array.isArray(caps.focusMode) && caps.focusMode.includes("continuous")) await applica({ focusMode: "continuous" });

  const torcia = $("#scan-torch"); torcia.hidden = !caps.torch;
  if (caps.torch) { let on = false; torcia.onclick = async () => { on = !on; await applica({ torch: on }); }; }

  const zoomBox = $("#scan-zoom"); zoomBox.hidden = true; zoomBox.innerHTML = "";
  if (caps.zoom && caps.zoom.max > caps.zoom.min) {
    const livelli = [1, 2, 3, 4].filter((z) => z >= caps.zoom.min && z <= caps.zoom.max);
    if (livelli.length > 1) {
      const scegli = async (z) => { if (await applica({ zoom: z })) { S.conf.zoom = z; idb.set("conf", S.conf); } segna(z); };
      const segna = (z) => zoomBox.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.z) === z)));
      zoomBox.innerHTML = livelli.map((z) => `<button type="button" data-z="${z}" aria-pressed="false">${z}x</button>`).join("");
      zoomBox.onclick = (e) => { const b = e.target.closest("button[data-z]"); if (b) scegli(Number(b.dataset.z)); };
      zoomBox.hidden = false;
      const iniziale = livelli.includes(S.conf.zoom) ? S.conf.zoom : livelli.includes(2) ? 2 : livelli[0];
      await scegli(iniziale);
    }
  }

  const video = $("#scan-video");
  const fuoco = Array.isArray(caps.focusMode) && (caps.focusMode.includes("single-shot") || caps.pointsOfInterest);
  video.onclick = fuoco ? async (e) => {
    const r = video.getBoundingClientRect();
    const p = { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    const ok = await applica({ pointsOfInterest: [p], focusMode: caps.focusMode.includes("single-shot") ? "single-shot" : "continuous" });
    if (ok) ultimoLetto("Messa a fuoco…");
  } : null;

  // Android: rinnovo periodico della messa a fuoco al centro, dove il telefono lo consente
  clearInterval(SC.fuocoTimer);
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes("single-shot") && caps.pointsOfInterest) {
    SC.fuocoTimer = setInterval(() => { if (!SC.pausa) applica({ pointsOfInterest: [{ x: 0.5, y: 0.5 }], focusMode: "single-shot" }); }, 2500);
  }

  const cam = $("#scan-cam"); cam.hidden = true;
  try {
    const n = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput").length;
    cam.hidden = n < 2;
    cam.onclick = cambiaFotocamera;
  } catch (_) {}

  // riga informativa: quale fotocamera e cosa supporta (utile per capire i limiti del telefono)
  const set = tr?.getSettings ? tr.getSettings() : {};
  const info = [
    tr?.label || "fotocamera",
    set.width && set.height ? `${set.width}×${set.height}` : "",
    caps.zoom ? "zoom sì" : "zoom no",
    Array.isArray(caps.focusMode) ? "fuoco: " + caps.focusMode.join("/") : "fuoco gestito dal telefono",
    caps.torch ? "torcia sì" : "",
  ].filter(Boolean).join(" · ");
  $("#scan-info").textContent = info + (S.conf.cameraAuto ? " (scelta automatica)" : "");
}
function chiudiScanner() {
  SC.aperto = false;
  fermaFlusso();
  $("#scanner").hidden = true;
}
function pausaScanner() { if (SC.aperto) { SC.pausa = true; $("#scanner").hidden = true; } }
function riprendiScanner() { if (SC.aperto && SC.modo === "flusso") { SC.pausa = false; $("#scanner").hidden = false; } else if (SC.aperto) chiudiScanner(); }
function ultimoLetto(t) { const el = $("#scan-last"); if (el) el.textContent = t; }

function letto(codice) {
  codice = String(codice || "").trim();
  if (!codice) return;
  const now = Date.now();
  if (codice === SC.ultimo && now - SC.ultimoTs < 2500) return;
  SC.ultimo = codice; SC.ultimoTs = now;
  if (SC.modo === "campo") {
    feedback(true);
    const el = $(SC.campo); if (el) { el.value = codice; el.dispatchEvent(new Event("input")); }
    chiudiScanner(); $("#modal").hidden = false;
    return;
  }
  suCodice(codice);
}
function scanCampo(sel, titolo) {
  $("#modal").hidden = true;
  if (SC.aperto) chiudiScanner();
  apriScanner(titolo, "campo", sel);
}

/* ---------- eventi ---------- */
document.addEventListener("click", async (e) => {
  const t = e.target.closest("[data-act],[data-asset],[data-post],[data-undo],[data-gruppo],[data-anom-apri],[data-anom-rinvia],[data-anom-riprendi],[data-approva],[data-manca],[data-annulla-stato],[data-dismetti],[data-da-assegnare],[data-sosp-ok],[data-sosp-no],[data-albero]");
  if (!t) return;
  if (t.closest("#sheet")) { if (t.dataset.act && sheetHandler) { e.preventDefault(); sheetHandler(t.dataset.act); } return; }
  if (t.dataset.dismetti) return dismetti(t.dataset.dismetti);
  if (t.dataset.daAssegnare) return mettiDaAssegnare(t.dataset.daAssegnare);
  if (t.dataset.approva) { await registra({ tipo: "verifica", ms: t.dataset.approva, post: S.post }); feedback(true); return render(); }
  if (t.dataset.manca) { await registra({ tipo: "mancante", ms: t.dataset.manca, post: S.post }); return render(); }
  if (t.dataset.annullaStato) {
    const ms = t.dataset.annullaStato;
    const m = [...S.mod].reverse().find((x) => (x.tipo === "verifica" || x.tipo === "mancante") && x.ms === ms && x.post === S.post);
    if (m) return annulla(m.id);
    if (S.base) {   // verifica acquisita prima dell'ultimo svuotamento
      S.base.ver = (S.base.ver || []).filter(([x]) => x !== ms); S.base.manc = (S.base.manc || []).filter(([x]) => x !== ms);
      await idb.set("base", S.base); ricostruisci(); render();
    }
    return;
  }
  if (t.dataset.gruppo) { const g = t.dataset.gruppo; S.aperti.has(g) ? S.aperti.delete(g) : S.aperti.add(g); return render(); }
  if (t.dataset.anomApri) return apriAnomalia(t.dataset.anomApri);
  if (t.dataset.albero) {
    const ms = t.dataset.albero, y = t.getBoundingClientRect().top;
    S.alberoAperti.has(ms) ? S.alberoAperti.delete(ms) : S.alberoAperti.add(ms); S.alberoLiv = undefined;
    render();
    // tiene la riga toccata allo stesso punto dello schermo
    const el = document.querySelector(`.nodo-freccia[data-albero="${CSS.escape(ms)}"]`);
    if (el) window.scrollBy(0, el.getBoundingClientRect().top - y);
    return;
  }
  if (t.dataset.sospOk || t.dataset.sospNo) {
    const rif = t.dataset.sospOk || t.dataset.sospNo;
    const x = (S.sospesi || []).find((y) => y.e.id === rif);
    await registra({ tipo: t.dataset.sospOk ? "conferma_spostamento" : "scarta_spostamento", rif, ms: x ? x.e.ms : "" });
    toast(t.dataset.sospOk ? "Approvato: messo da assegnare" : "Scartato: resta nella postazione"); return render();
  }
  if (t.dataset.anomRinvia) {
    const a = anomalie().find((x) => x.k === t.dataset.anomRinvia);
    await registra({ tipo: "anomalia_rinviata", chiave: t.dataset.anomRinvia, testo: a ? a.t : "" });
    toast("Anomalia rinviata"); return render();
  }
  if (t.dataset.anomRiprendi) {
    const m = S.mod.find((x) => x.tipo === "anomalia_rinviata" && x.chiave === t.dataset.anomRiprendi);
    if (m) return annulla(m.id);
    if (S.base) { S.base.rinv = (S.base.rinv || []).filter((k) => k !== t.dataset.anomRiprendi); await idb.set("base", S.base); ricostruisci(); render(); }
    return;
  }
  if (t.dataset.asset) return schedaAsset(t.dataset.asset);
  if (t.dataset.post) {
    S.daAlbero = S.view === "albero"; if (S.daAlbero) S.alberoY = window.scrollY;
    return apriPostazione(t.dataset.post);
  }
  if (t.dataset.undo) return annulla(t.dataset.undo);
  switch (t.dataset.act) {
    case "importa": $("#file-import").click(); break;
    case "aggiornamenti": cercaAggiornamenti(true); break;
    case "aggiorna-ora": aggiornaOra(); break;
    case "installa":
      if (promptInstall) { promptInstall.prompt(); try { await promptInstall.userChoice; } catch (_) {} promptInstall = null; render(); }
      break;
    case "scan": apriScanner(S.post ? "Codice postazione o asset" : "Codice postazione"); break;
    case "cerca": S.view = "cerca"; render(); break;
    case "cerca-pulisci": S.cerca = ""; render(); break;
    case "albero": S.view = "albero"; S.post = null; render(); window.scrollTo(0, 0); break;
    case "albero-nuovi": case "albero-anom": {
      const f = t.dataset.act === "albero-nuovi" ? "nuovi" : "anom";
      S.alberoFiltro = S.alberoFiltro === f ? "" : f; if (S.alberoFiltro) apriRamiFiltro(f); render(); break;
    }
    // un solo pulsante: "Chiudi tutto" lascia solo le sedi chiuse, "Apri tutto" apre ogni ramo fino all'ultimo PN
    case "albero-chiudi": S.alberoAperti = new Set(); S.alberoLiv = 0; render(); break;
    case "albero-apri": S.alberoAperti = new Set([...S.figli.keys()].filter((k) => S.nodi.has(k))); S.alberoLiv = null; render(); break;
    case "liv-piu": case "liv-meno": {
      const L = typeof S.alberoLiv === "number" ? S.alberoLiv : livelloAttuale();
      apriFinoA(Math.max(0, Math.min(livelliAlbero().length - 1, L + (t.dataset.act === "liv-piu" ? 1 : -1)))); render(); break;
    }
    case "ultima": apriPostazione(S.conf.ultima); break;
    case "nuova-post": formNuovaPostazione(""); break;
    case "nuovo-asset": formNuovoAsset(""); break;
    case "aggiungi-esistente": aggiungiEsistente(); break;
    case "mod-post": schedaPostazione(""); break;
    case "mod": S.view = "mod"; render(); break;
    case "esporta": esporta(); break;
    case "esporta-completo": esporta(true); break;
    case "esporta-menu": menuEsporta(); break;
    case "indietro":   // pulsante dell'intestazione fissa: come i pulsanti in fondo alla pagina
      if (S.view === "post" && S.daAlbero) { S.view = "albero"; S.post = null; S.daAlbero = false; render(); window.scrollTo(0, S.alberoY || 0); }
      else { S.view = "home"; S.post = null; S.daAlbero = false; render(); window.scrollTo(0, 0); }
      break;
    case "home": S.view = "home"; S.post = null; S.daAlbero = false; render(); break;
    case "torna-albero": S.view = "albero"; S.post = null; S.daAlbero = false; render(); window.scrollTo(0, S.alberoY || 0); break;
    case "post-ok":
      if (S.base?.riv?.[S.post]) { delete S.base.riv[S.post]; await idb.set("base", S.base); }
      await registra({ tipo: "postazione_verificata", post: S.post }); toast("Postazione verificata"); render(); break;
    case "tutti-mancanti":
      apriSheet(`<h1>Segnare come mancanti?</h1><p>Tutti gli asset di questa postazione non ancora verificati verranno segnati come mancanti.</p>
        <div class="actions"><button class="btn danger" data-act="si">Sì, segna mancanti</button><button class="btn" data-act="no">Annulla</button></div>`, async (a) => {
          if (a === "si") for (const x of attesi(S.post)) if (!statoAsset(x.ms, S.post)) await registra({ tipo: "mancante", ms: x.ms, post: S.post });
          chiudiSheet(); render();
        });
      break;
    case "svuota":
      apriSheet(`<h1>Svuotare le modifiche?</h1><p>${S.conf.esportato === S.mod.length ? "Hai già esportato queste modifiche." : "<b>Non hai esportato tutte le modifiche.</b> Esportale prima, altrimenti vanno perse."} Asset approvati e postazioni verificate restano.</p>
        <div class="actions"><button class="btn danger" data-act="si">Svuota</button><button class="btn" data-act="no">Annulla</button></div>`, async (a) => {
          if (a === "si") { await svuotaModifiche(); ricostruisci(); aggiornaSync(); }
          chiudiSheet(); render();
        });
      break;
  }
});
document.addEventListener("change", (e) => {
  if (e.target.id !== "liv-sel") return;
  const v = e.target.value;
  if (v === "post") apriFinoPostazioni(); else if (v) apriFinoA(Number(v));
  render();
});
document.addEventListener("input", (e) => {
  if (e.target.id === "h-op") { S.conf.operatore = e.target.value.trim(); idb.set("conf", S.conf); }
  if (e.target.id === "c-q") { S.cerca = e.target.value; risultatiCerca(); }
  if (e.target.id === "e-q") risultatiEsistente();
  if (e.target.id === "a-copia-q") risultatiCopia();
});
document.addEventListener("submit", (e) => {
  if (e.target.id === "k-form") { e.preventDefault(); const v = $("#k-in").value; $("#k-in").value = ""; suCodice(v); }
  if (e.target.id === "scan-form") { e.preventDefault(); const v = $("#scan-input").value; $("#scan-input").value = ""; SC.ultimo = ""; letto(v); }
});
$("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") { chiudiSheet(); riprendiScanner(); } });
$("#scan-close").addEventListener("click", () => { const campo = SC.modo === "campo"; chiudiScanner(); if (campo) $("#modal").hidden = false; });
$("#fab-scan").addEventListener("click", () => apriScanner(S.post ? "Codice postazione o asset" : "Codice postazione"));
$("#btn-home").addEventListener("click", () => { S.view = "home"; render(); });
$("#file-import").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) importa(f); });

/* ---------- avvio ---------- */
(async function avvio() {
  try {
    await idb.open();
    S.dati = (await idb.get("dati")) || null;
    S.mod = (await idb.get("mod")) || [];
    S.base = (await idb.get("base")) || null;
    S.conf = (await idb.get("conf")) || {};
  } catch (_) {
    toast("Memoria del browser non disponibile: le modifiche non verranno salvate", true);
  }
  if (!S.conf.dispositivo) { S.conf.dispositivo = uid(); try { await idb.set("conf", S.conf); } catch (_) {} }
  ricostruisci(); aggiornaSync(); render();
  if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  if (location.search.includes("aggiorna=")) { history.replaceState(null, "", location.pathname); toast("App aggiornata alla versione " + APP_VERSIONE.numero); }
  if (navigator.onLine !== false) cercaAggiornamenti(false);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && navigator.onLine !== false) cercaAggiornamenti(false); });
})();
