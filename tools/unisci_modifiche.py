"""Unisce i file di modifiche esportati dall'app Censimento e prepara l'import MAINSIM.

Uso:
    python -X utf8 unisci_modifiche.py <export_ASSET.xlsx> <modifiche1.json> [modifiche2.json ...] [--out cartella]

Produce nella cartella di output:
  - IMPORT CENSIMENTO <data>.xlsx : copia dell'export ASSET con _action = AGGIORNARE / INSERIRE sulle righe da cambiare
  - REPORT CENSIMENTO <data>.md  : conflitti, verifiche, mancanti, note, punti da controllare
  - MODIFICHE UNITE <data>.json  : tutte le operazioni unite, in ordine di tempo

Regole:
  - le operazioni si applicano in ordine di orario; a parità di campo vince l'ultima (e il conflitto va nel report);
  - le colonne dell'export si trovano per intestazione (riga 1), mai per posizione;
  - il file Excel si scrive con Excel (win32com), così formule e convalide del modello MAINSIM restano intatte;
  - nuove postazioni e nuovi asset: riga INSERIRE con _tpl_code; i figli di una riga nuova la richiamano con _tpl_prt_code.
"""
import collections
import datetime
import json
import os
import shutil
import sys
import time

import openpyxl

CAMPI = {"art": "Numero di serie ART", "t": "Descrizione breve", "s": "Seriale", "m": "Modello", "pr": "Produttore", "st": "Stato", "cls": "Classe"}
NOMI_CAMPI = {"art": "codice ART", "t": "descrizione", "s": "seriale", "m": "modello", "pr": "produttore", "st": "stato", "cls": "classe", "prt": "posizione"}


def carica_modifiche(percorsi):
    eventi, fonti = [], []
    for p in percorsi:
        d = json.load(open(p, encoding="utf-8"))
        if d.get("formato") != "censimento-mainsim-modifiche/1":
            sys.exit(f"{p}: non è un file di modifiche dell'app Censimento")
        op = d.get("operatore") or os.path.basename(p)
        fonti.append({"file": os.path.basename(p), "operatore": op, "fonte": d.get("fonte"), "esportato": d.get("esportato"), "n": len(d["modifiche"])})
        for m in d["modifiche"]:
            m = dict(m)
            m["op"] = m.get("op") or op
            m["_file"] = op
            eventi.append(m)
    eventi.sort(key=lambda m: m["ts"])
    ids = collections.Counter(m["id"] for m in eventi)
    doppi = [i for i, n in ids.items() if n > 1]
    if doppi:
        eventi = list({m["id"]: m for m in eventi}.values())  # stesso file importato due volte
        eventi.sort(key=lambda m: m["ts"])
    return eventi, fonti, doppi


def leggi_export(percorso):
    ws = openpyxl.load_workbook(percorso, read_only=True, data_only=True)["ASSET"]
    righe = ws.iter_rows(values_only=True)
    intest = [str(c).strip() if c is not None else "" for c in next(righe)]
    col = {h: i for i, h in enumerate(intest) if h}
    for h in ["_action", "_ms_code", "_ms_prt_code", "_tpl_code", "_tpl_prt_code", "Asset Padre", *CAMPI.values()]:
        if h not in col:
            sys.exit(f"Colonna mancante nell'export: '{h}'")
    nodi, riga_di = {}, {}
    for n, r in enumerate(righe, start=2):
        ms = r[col["_ms_code"]]
        if ms is None or not str(ms).strip().replace(".0", "").isdigit():
            continue
        ms = str(int(float(ms)))
        rec = {k: ("" if r[col[h]] is None else str(r[col[h]]).strip()) for k, h in CAMPI.items()}
        prt = r[col["_ms_prt_code"]]
        rec["prt"] = str(int(float(prt))) if prt not in (None, "") else ""
        nodi[ms] = rec
        riga_di[ms] = n
    return intest, col, nodi, riga_di


def calcola_sospesi(eventi, nodi):
    """Stessa regola dell'app (calcolaSospesi in app.js): uno spostamento in "da assegnare" fatto DOPO che un altro
    operatore aveva messo l'asset in una postazione non si applica finché non viene approvato dall'app
    (evento conferma_spostamento). Gli spostamenti scartati (scarta_spostamento) non si applicano mai."""
    base = dict(nodi)
    for m in eventi:
        if m["tipo"] in ("nuova_postazione", "nuovo_asset"):
            base[m["ms"]] = m["dati"]
    confermati = {m.get("rif") for m in eventi if m["tipo"] == "conferma_spostamento"}
    scartati = {m.get("rif") for m in eventi if m["tipo"] == "scarta_spostamento"}
    is_post = lambda ms: bool(ms in base and (base[ms].get("cls") == "Postazione" or str(base[ms].get("cls") or "").startswith("Post")))
    da_assegnare = lambda m: bool(m.get("daAssegnare")) or "da assegnare" in str(base.get(m.get("a"), {}).get("t") or "").lower()
    sospesi, ultimo = {}, {}
    for m in eventi:
        if m["tipo"] != "sposta" or m["id"] in scartati:
            continue
        prima = ultimo.get(m["ms"])
        if m["id"] not in confermati and da_assegnare(m) and prima and (prima.get("op") or "") != (m.get("op") or "") and is_post(prima["a"]):
            sospesi[m["id"]] = (m, prima)
            continue
        ultimo[m["ms"]] = m
    return sospesi, scartati


def unisci(eventi, nodi):
    nuovi = collections.OrderedDict()   # ms provvisorio -> dati
    finale = collections.defaultdict(dict)   # ms -> campo -> (valore, evento)
    storia = collections.defaultdict(list)   # (ms, campo) -> [(valore, evento)]
    note, verifiche, mancanti, post_ok, rinviate = {}, {}, {}, {}, []

    def imposta(ms, campo, valore, m):
        finale[ms][campo] = (valore, m)
        storia[(ms, campo)].append((valore, m))

    sospesi, scartati = calcola_sospesi(eventi, nodi)

    for m in eventi:
        t = m["tipo"]
        if t in ("nuova_postazione", "nuovo_asset"):
            nuovi[m["ms"]] = {"tipo": t, **m["dati"], "_ev": m}
        elif t == "sposta":
            if m["id"] in sospesi or m["id"] in scartati:
                continue
            imposta(m["ms"], "prt", m["a"], m)
        elif t == "dismissione":
            imposta(m["ms"], "prt", m["a"], m)
            imposta(m["ms"], "st", "Dismesso", m)
        elif t == "modifica":
            for k, v in m["campi"].items():
                imposta(m["ms"], k, v, m)
        elif t == "nota":
            note[m["ms"]] = (m.get("testo", ""), m)
        elif t == "verifica":
            verifiche[m["ms"]] = (m["post"], m); mancanti.pop(m["ms"], None)
        elif t == "mancante":
            mancanti[m["ms"]] = (m["post"], m); verifiche.pop(m["ms"], None)
        elif t == "postazione_verificata":
            post_ok[m["post"]] = m
        elif t == "anomalia_rinviata":
            rinviate.append(m)

    # conflitti: stesso campo dello stesso asset portato a valori diversi da operatori diversi
    conflitti = []
    for (ms, campo), L in storia.items():
        per_op = {}
        for v, m in L:
            per_op[m.get("op") or m["_file"]] = (v, m)
        if len(per_op) > 1 and len({v for v, _ in per_op.values()}) > 1:
            conflitti.append({"ms": ms, "campo": campo, "valori": sorted(per_op.items(), key=lambda x: x[1][1]["ts"]), "vince": L[-1]})
    # i campi dei nodi nuovi modificati dopo la creazione vanno nei dati della riga INSERIRE
    for ms in list(finale):
        if ms in nuovi:
            for k, (v, _) in finale.pop(ms).items():
                nuovi[ms][k] = v
    return nuovi, finale, note, verifiche, mancanti, post_ok, rinviate, conflitti, list(sospesi.values())


def descr(ms, nodi, nuovi):
    n = nodi.get(ms) or nuovi.get(ms) or {}
    return " – ".join(x for x in (n.get("art"), n.get("t")) if x) or ms


def scrivi_import(export, uscita, col, riga_di, nodi, nuovi, finale):
    """Copia l'export e marca le righe con Excel (win32com)."""
    import pythoncom  # noqa: F401
    import win32com.client as w

    shutil.copy2(export, uscita)

    def retry(f, n=60):
        for _ in range(n):
            try:
                return f()
            except Exception as e:
                if "respinta" not in str(e) and "-2147418111" not in str(e):
                    raise
                time.sleep(0.5)
        return f()

    xl = w.DispatchEx("Excel.Application"); xl.Visible = False; xl.DisplayAlerts = False
    wb = retry(lambda: xl.Workbooks.Open(os.path.abspath(uscita)))
    try:
        retry(lambda: setattr(xl, "Calculation", -4135))
        ws = retry(lambda: wb.Worksheets("ASSET"))
        c = lambda h: col[h] + 1
        put = lambda r, h, v: retry(lambda: setattr(ws.Cells(r, c(h)), "Value", v))
        tpl = {}
        # righe nuove in fondo: prima le postazioni, poi gli asset (un figlio può richiamare un padre nuovo)
        ultima = retry(lambda: ws.Cells(ws.Rows.Count, c("Descrizione breve")).End(-4162).Row)
        ordine = [k for k, v in nuovi.items() if v["tipo"] == "nuova_postazione"] + [k for k, v in nuovi.items() if v["tipo"] == "nuovo_asset"]
        for i, ms in enumerate(ordine, start=1):
            tpl[ms] = f"CENS{i:03d}"
        r = ultima
        for ms in ordine:
            d = nuovi[ms]; r += 1
            put(r, "_action", "INSERIRE")
            put(r, "_tpl_code", tpl[ms])
            if d.get("prt") in tpl:
                put(r, "_tpl_prt_code", tpl[d["prt"]])
            else:
                put(r, "_ms_prt_code", d.get("prt", ""))
            for k, h in CAMPI.items():
                v = d.get(k, "")
                if k == "st" and not v:
                    v = "In servizio"
                if v:
                    retry(lambda: setattr(ws.Cells(r, c(h)), "NumberFormat", "@"))
                    put(r, h, v)
        # righe esistenti modificate
        for ms, campi in finale.items():
            if ms not in riga_di:
                continue
            r = riga_di[ms]
            put(r, "_action", "AGGIORNARE")
            for k, (v, _) in campi.items():
                if k == "prt":
                    if v in tpl:
                        put(r, "_ms_prt_code", "")
                        put(r, "Asset Padre", "")
                        put(r, "_tpl_prt_code", tpl[v])
                    else:
                        put(r, "_ms_prt_code", v)
                        put(r, "Asset Padre", v)
                else:
                    retry(lambda: setattr(ws.Cells(r, c(CAMPI[k])), "NumberFormat", "@"))
                    put(r, CAMPI[k], v)
        retry(lambda: setattr(xl, "Calculation", -4105))
        retry(lambda: wb.Save())
    finally:
        wb.Close(False); xl.Quit()
    return tpl


def main():
    args = sys.argv[1:]
    out = None
    if "--out" in args:
        i = args.index("--out"); out = args[i + 1]; del args[i:i + 2]
    if len(args) < 2:
        sys.exit(__doc__)
    export, files = args[0], args[1:]
    out = out or os.path.dirname(os.path.abspath(export))
    oggi = datetime.date.today().strftime("%Y-%m-%d")

    eventi, fonti, doppi = carica_modifiche(files)
    intest, col, nodi, riga_di = leggi_export(export)
    nuovi, finale, note, verifiche, mancanti, post_ok, rinviate, conflitti, sospesi = unisci(eventi, nodi)
    for f in fonti:
        if f["fonte"] and os.path.basename(export) != f["fonte"]:
            print(f"ATTENZIONE: {f['file']} è stato fatto sui dati di {f['fonte']}, l'export usato è {os.path.basename(export)}")

    # controlli
    sconosciuti = [ms for ms in finale if ms not in riga_di]
    cod_nuovi = collections.Counter(d.get("art", "").upper() for d in nuovi.values() if d.get("art"))
    esistenti = {n["art"].upper(): ms for ms, n in nodi.items() if n["art"]}
    codici_doppi = [a for a, k in cod_nuovi.items() if k > 1 or a in esistenti]
    for ms, campi in finale.items():
        if "art" in campi and campi["art"][0].upper() in esistenti and esistenti[campi["art"][0].upper()] != ms:
            codici_doppi.append(campi["art"][0])
    senza_art = [ms for ms, d in nuovi.items() if not d.get("art")]
    classe_sospetta = [ms for ms, d in nuovi.items() if d.get("tipo") == "nuovo_asset" and d.get("cls") == "Attrezzatura" and d.get("t", "").upper().split()[0] in ("PC", "MONITOR")]
    seriali_strani = [(ms, campi["s"][0]) for ms, campi in finale.items() if "s" in campi and campi["s"][0].strip("-").strip() == ""]

    os.makedirs(out, exist_ok=True)
    f_import = os.path.join(out, f"IMPORT CENSIMENTO {oggi}.xlsx")
    tpl = scrivi_import(export, f_import, col, riga_di, nodi, nuovi, finale)
    # nuovi_tpl (codice provvisorio N-... -> CENSnnn) serve a crea_dati.py per ricollegare le verifiche dei nuovi
    json.dump({"formato": "censimento-mainsim-unione/1", "export": os.path.basename(export), "fonti": fonti, "nuovi_tpl": tpl, "modifiche": eventi},
              open(os.path.join(out, f"MODIFICHE UNITE {oggi}.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

    d = lambda ms: descr(ms, nodi, nuovi)
    hm = lambda m: datetime.datetime.fromisoformat(m["ts"].replace("Z", "+00:00")).astimezone().strftime("%H:%M")
    righe = [f"# Report censimento – {oggi}", "",
             f"Export MAINSIM di partenza: `{os.path.basename(export)}`. File di import: `{os.path.basename(f_import)}`.", "",
             "| Operatore | File | Operazioni | Esportato |", "|---|---|---|---|"]
    for f in fonti:
        righe.append(f"| {f['operatore']} | {f['file']} | {f['n']} | {f['esportato'][:16].replace('T', ' ')} |")
    if doppi:
        righe += ["", f"_{len(doppi)} operazioni presenti in più file sono state contate una volta sola._"]
    aggiorna = sum(1 for ms in finale if ms in riga_di)
    righe += ["", "## Riepilogo import", "",
              f"- **AGGIORNARE**: {aggiorna} righe esistenti (spostamenti, dismissioni, correzioni di dati)",
              f"- **INSERIRE**: {sum(1 for v in nuovi.values() if v['tipo'] == 'nuova_postazione')} postazioni e {sum(1 for v in nuovi.values() if v['tipo'] == 'nuovo_asset')} asset nuovi (codici provvisori `CENSnnn` nella colonna _tpl_code)",
              f"- Postazioni verificate: {len(post_ok)} · asset approvati: {len(verifiche)} · asset mancanti: {len(mancanti)} · note: {len(note)}"]

    righe += ["", f"## Conflitti ({len(conflitti)})", "", "_Stesso dato cambiato in modo diverso da due operatori. Nell'import vale l'ultima modifica in ordine di tempo: controllare che sia quella giusta._", ""]
    for cf in conflitti:
        val = lambda v: d(v) if cf["campo"] == "prt" else f'"{v}"'
        righe.append(f"- [ ] **{d(cf['ms'])}** – {NOMI_CAMPI.get(cf['campo'], cf['campo'])}: " +
                     "; ".join(f"{op} {hm(m)} → {val(v)}" for op, (v, m) in cf["valori"]) +
                     f". **Nell'import: {val(cf['vince'][0])}**")
    if not conflitti:
        righe.append("Nessun conflitto.")

    righe += ["", f"## Spostamenti in \"da assegnare\" da verificare ({len(sospesi)})", "",
              "_Tolti e messi \"da assegnare\" dopo che un altro operatore li aveva messi in una postazione. **Non sono nell'import**: l'asset resta nella postazione. Per applicarli: nell'app \"Approva\", poi esportare e rilanciare lo strumento._", ""]
    for m, prima in sospesi:
        righe.append(f"- [ ] **{d(m['ms'])}**: {prima['op']} {hm(prima)} → {d(prima['a'])}; {m['op']} {hm(m)} → {d(m['a'])}. **Nell'import: resta in {d(prima['a'])}**")
    if not sospesi:
        righe.append("Nessuno.")

    righe += ["", "## Da controllare prima dell'import", ""]
    if codici_doppi:
        righe.append(f"- [ ] Codici ART già esistenti o ripetuti: {', '.join(sorted(set(codici_doppi)))}")
    for ms, s in seriali_strani:
        righe.append(f"- [ ] {d(ms)}: seriale impostato a \"{s}\" (era \"{nodi[ms]['s'] if ms in nodi else ''}\"). Se il seriale non esiste va lasciato vuoto?")
    for ms in classe_sospetta:
        righe.append(f"- [ ] Nuovo asset \"{nuovi[ms]['t']}\" in {d(nuovi[ms]['prt'])}: classe Attrezzatura, forse va PC o Monitor")
    if senza_art:
        righe.append(f"- [ ] {len(senza_art)} asset nuovi senza codice ART: vengono creati senza etichetta; se vanno etichettati, assegnare il codice ATT/MAC prima dell'import")
    if sconosciuti:
        righe.append(f"- [ ] {len(sconosciuti)} asset modificati non trovati nell'export (forse cancellati nel frattempo): {', '.join(sconosciuti)}")
    righe.append("- [ ] Verificare in MAINSIM, alla prima importazione, che le righe INSERIRE figlie di una postazione nuova si colleghino tramite `_tpl_prt_code` (se il Data Manager non lo accetta: importare prima le postazioni, rifare l'export e rilanciare lo strumento)")

    righe += ["", f"## Asset nuovi ({len(nuovi)})", "", "| Codice provvisorio | Tipo | Codice ART | Descrizione | Classe | Seriale | Modello | Produttore | Sotto | Operatore |", "|---|---|---|---|---|---|---|---|---|---|"]
    for ms, x in nuovi.items():
        righe.append(f"| {tpl.get(ms, '')} | {'Postazione' if x['tipo'] == 'nuova_postazione' else 'Asset'} | {x.get('art', '')} | {x.get('t', '')} | {x.get('cls', '')} | {x.get('s', '')} | {x.get('m', '')} | {x.get('pr', '')} | {d(x.get('prt', ''))} | {x['_ev']['op']} |")

    righe += ["", f"## Spostamenti e modifiche ({len(finale)})", "", "| Asset | Modifica | Operatore |", "|---|---|---|"]
    for ms, campi in finale.items():
        prima = nodi.get(ms, {})
        txt = []
        for k, (v, m) in campi.items():
            if k == "prt":
                txt.append(f"posizione: {d(prima.get('prt', ''))} → {d(v)}" + (" (dismissione)" if m["tipo"] == "dismissione" else " (da assegnare)" if m.get("daAssegnare") else ""))
            else:
                txt.append(f"{NOMI_CAMPI.get(k, k)}: \"{prima.get(k, '')}\" → \"{v}\"")
        righe.append(f"| {d(ms)} | {'; '.join(txt)} | {', '.join(sorted({m['op'] for _, m in campi.values()}))} |")

    righe += ["", f"## Postazioni verificate ({len(post_ok)})", ""]
    for p, m in post_ok.items():
        righe.append(f"- {d(p)} ({m['op']}, {hm(m)})")
    righe += ["", f"## Asset mancanti ({len(mancanti)})", ""]
    righe += [f"- {d(ms)} in {d(p)} ({m['op']})" for ms, (p, m) in mancanti.items()] or ["Nessuno."]
    righe += ["", f"## Note ({len(note)})", "", "_Le note non vanno in MAINSIM con questo import: riportarle a mano o decidere un campo (es. Descrizione completa)._", ""]
    righe += [f"- **{d(ms)}**: {t} ({m['op']})" for ms, (t, m) in note.items()] or ["Nessuna."]
    if rinviate:
        righe += ["", f"## Anomalie rinviate ({len(rinviate)})", ""] + [f"- {m.get('testo') or m['chiave']} ({m['op']})" for m in rinviate]

    f_rep = os.path.join(out, f"REPORT CENSIMENTO {oggi}.md")
    open(f_rep, "w", encoding="utf-8").write("\n".join(righe) + "\n")
    print(f"Import: {f_import}\nReport: {f_rep}")
    print(f"AGGIORNARE {aggiorna}, INSERIRE {len(nuovi)}, conflitti {len(conflitti)}, spostamenti da verificare {len(sospesi)}, operazioni {len(eventi)}")


if __name__ == "__main__":
    main()
