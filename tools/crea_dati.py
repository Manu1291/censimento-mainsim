"""Crea il file dati per l'app Censimento a partire da un export ASSET di MAINSIM.

Uso:
    python -X utf8 crea_dati.py ["export.xlsx"] [cartella_output] [--import "IMPORT.xlsx"] [--no-import]

Senza argomenti si aprono le finestre per scegliere:
  1. l'export ASSET di MAINSIM (parte da MAINSIM\\File Data Manager\\EXPORT);
  2. la cartella dove salvare il file dati (propone l'ultima usata);
  3. facoltativo: il file IMPORT del censimento già caricato in MAINSIM.

Il punto 3 serve a non perdere le verifiche fatte sulle postazioni e sugli asset creati nell'app.
Nell'app hanno un codice provvisorio (N-...); MAINSIM, all'import, assegna i codici _ms_code veri
in sequenza, nello stesso ordine delle righe INSERIRE. Dal file IMPORT (righe INSERIRE e codice
massimo dell'export di partenza) e dal "MODIFICHE UNITE ....json" che sta accanto si ricava la
corrispondenza codice provvisorio -> codice MAINSIM, scritta nel file dati come "mappa".
L'app la usa per ricollegare le verifiche, anche se in MAINSIM la descrizione è stata cambiata.

Le colonne vengono trovate per intestazione (riga 1), mai per posizione.
Il file prodotto contiene dati aziendali: si importa sul telefono e NON va pubblicato
(la cartella dati/ è esclusa da git).
"""
import collections
import datetime
import glob
import json
import os
import sys

import openpyxl

COLONNE = {
    "ms": "_ms_code",
    "prt": "_ms_prt_code",
    "art": "Numero di serie ART",
    "t": "Descrizione breve",
    "cls": "Classe",
    "s": "Seriale",
    "tipo": "Tipo",
    "m": "Modello",
    "pr": "Produttore",
    "st": "Stato",
}
ESCLUSI = {"Cancellato"}

QUI = os.path.dirname(os.path.abspath(__file__))
CARTELLA_EXPORT = os.path.join(QUI, "..", "..", "MAINSIM", "File Data Manager", "EXPORT")
CARTELLA_DATI = os.path.abspath(os.path.join(QUI, "..", "dati"))
CARTELLA_IMPORT = os.path.abspath(os.path.join(QUI, "..", "..", "Piani gestione macchine critiche"))
CONF = os.path.join(CARTELLA_DATI, ".crea_dati.json")   # ultima cartella usata (dati/ è fuori da git)


def testo(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v).strip()


def codice(v):
    t = testo(v)
    return t if t.isdigit() else ""


def leggi_conf():
    try:
        return json.load(open(CONF, encoding="utf-8"))
    except Exception:
        return {}


def salva_conf(**kw):
    c = leggi_conf(); c.update(kw)
    try:
        os.makedirs(CARTELLA_DATI, exist_ok=True)
        json.dump(c, open(CONF, "w", encoding="utf-8"), ensure_ascii=False)
    except Exception:
        pass


def _tk():
    import tkinter as tk
    root = tk.Tk(); root.withdraw(); root.attributes("-topmost", True)
    return root


def scegli_file(titolo, cartella, obbligatorio=True):
    from tkinter import filedialog
    root = _tk()
    p = filedialog.askopenfilename(title=titolo, initialdir=cartella if cartella and os.path.isdir(cartella) else None,
                                   filetypes=[("Excel", "*.xlsx"), ("Tutti i file", "*.*")])
    root.destroy()
    if not p and obbligatorio:
        sys.exit("Nessun file scelto: operazione annullata.")
    return p


def scegli_cartella():
    from tkinter import filedialog
    ultima = leggi_conf().get("cartella_output")
    iniziale = ultima if ultima and os.path.isdir(ultima) else CARTELLA_DATI
    root = _tk()
    p = filedialog.askdirectory(title="Dove salvo il file dati? (Annulla = cartella dati dell'app)", initialdir=iniziale, mustexist=False)
    root.destroy()
    return p or CARTELLA_DATI


def chiedi(titolo, domanda):
    from tkinter import messagebox
    root = _tk()
    r = messagebox.askyesno(titolo, domanda, parent=root)
    root.destroy()
    return r


def leggi_asset(percorso):
    """Righe del foglio ASSET come dizionari {intestazione: valore}, nell'ordine del file."""
    ws = openpyxl.load_workbook(percorso, read_only=True, data_only=True)["ASSET"]
    righe = ws.iter_rows(values_only=True)
    intest = [testo(c) for c in next(righe)]
    return intest, [dict(zip(intest, r)) for r in righe]


# ---------- corrispondenza codici provvisori dell'app -> codici MAINSIM ----------

def trova_unione(f_import):
    """Il MODIFICHE UNITE ....json prodotto insieme al file IMPORT (stessa cartella)."""
    cart = os.path.dirname(os.path.abspath(f_import))
    stem = os.path.splitext(os.path.basename(f_import))[0]
    cand = glob.glob(os.path.join(cart, "MODIFICHE UNITE*.json"))
    for c in cand:   # stesso suffisso: "IMPORT_26_12_02.xlsx" <-> "MODIFICHE UNITE IMPORT_26_12_02.json"
        if stem.lower() in os.path.basename(c).lower():
            return c
    if len(cand) == 1:
        return cand[0]
    if cand:   # il più vicino nel tempo al file IMPORT
        t = os.path.getmtime(f_import)
        return min(cand, key=lambda c: abs(os.path.getmtime(c) - t))
    return None


def tpl_da_unione(unione):
    """Codice CENSnnn -> codice provvisorio N-..., con la stessa regola di unisci_modifiche.py:
    prima le nuove postazioni, poi i nuovi asset, ciascuno nell'ordine di creazione."""
    if unione.get("nuovi_tpl"):   # scritto da unisci_modifiche.py dal 2026-12-03
        return {cens: n for n, cens in unione["nuovi_tpl"].items()}
    nuovi = collections.OrderedDict()
    for m in unione.get("modifiche", []):
        if m.get("tipo") in ("nuova_postazione", "nuovo_asset"):
            nuovi[m["ms"]] = {"tipo": m["tipo"], **(m.get("dati") or {})}
    ordine = [k for k, v in nuovi.items() if v["tipo"] == "nuova_postazione"] + [k for k, v in nuovi.items() if v["tipo"] == "nuovo_asset"]
    return {f"CENS{i:03d}": ms for i, ms in enumerate(ordine, start=1)}


def calcola_mappa(f_import, nodi_export):
    """Restituisce ({N-...: ms MAINSIM}, messaggi). Mappa vuota se i controlli non tornano."""
    msg = []
    f_unione = trova_unione(f_import)
    if not f_unione:
        return {}, [f"Non trovo il file 'MODIFICHE UNITE ....json' accanto a {os.path.basename(f_import)}: verifiche dei nuovi asset non ricollegate."]
    msg.append(f"Modifiche unite: {os.path.basename(f_unione)}")
    tpl = tpl_da_unione(json.load(open(f_unione, encoding="utf-8")))

    intest, righe = leggi_asset(f_import)
    for h in ("_action", "_ms_code", "_ms_prt_code", "_tpl_code", "_tpl_prt_code"):
        if h not in intest:
            return {}, msg + [f"Il file IMPORT non ha la colonna '{h}'."]
    base = {codice(r["_ms_code"]) for r in righe} - {""}
    ins = [r for r in righe if testo(r["_action"]).upper() == "INSERIRE" and testo(r["_tpl_code"])]
    if not ins or not base:
        return {}, msg + ["Nel file IMPORT non ci sono righe INSERIRE: niente da ricollegare."]
    massimo = max(int(x) for x in base)

    # MAINSIM numera le righe nuove in sequenza, nell'ordine in cui stanno nel file IMPORT
    nuovi_ms = sorted((n for n in nodi_export if n["ms"] not in base and int(n["ms"]) > massimo), key=lambda n: int(n["ms"]))
    if len(nuovi_ms) < len(ins):
        return {}, msg + [f"L'export ha {len(nuovi_ms)} codici nuovi ma l'IMPORT ha {len(ins)} righe INSERIRE: "
                          "l'import non risulta caricato in MAINSIM (o l'export è precedente). Verifiche dei nuovi non ricollegate."]
    cens_ms = {testo(r["_tpl_code"]): n["ms"] for r, n in zip(ins, nuovi_ms)}

    # controllo: il padre in MAINSIM deve essere quello scritto nella riga INSERIRE
    ok, diversi = 0, []
    for r, n in zip(ins, nuovi_ms):
        atteso = codice(r["_ms_prt_code"]) or cens_ms.get(testo(r["_tpl_prt_code"]), "")
        if n.get("prt", "") == atteso:
            ok += 1
        else:
            diversi.append(f"  {testo(r['_tpl_code'])} '{testo(r.get('Descrizione breve'))}' -> {n['ms']} '{n.get('t', '')}': padre {n.get('prt', '-')} invece di {atteso or '-'}")
    if ok < 0.8 * len(ins):
        return {}, msg + [f"Solo {ok} righe nuove su {len(ins)} hanno il padre atteso: corrispondenza incerta, verifiche dei nuovi NON ricollegate."] + diversi
    mappa = {tpl[c]: ms for c, ms in cens_ms.items() if c in tpl}
    msg.append(f"Nuovi asset/postazioni ricollegati: {len(mappa)} su {len(ins)} righe INSERIRE (codici {nuovi_ms[0]['ms']}–{nuovi_ms[len(ins) - 1]['ms']}).")
    if diversi:
        msg.append(f"{len(diversi)} con padre diverso da quello dell'IMPORT (spostati dopo in MAINSIM?), collegati lo stesso:")
        msg += diversi
    senza = [c for c in cens_ms if c not in tpl]
    if senza:
        msg.append(f"{len(senza)} righe INSERIRE non hanno un codice provvisorio nelle modifiche unite (aggiunte a mano?): {', '.join(senza)}")
    return mappa, msg


def main():
    args = sys.argv[1:]
    f_import, chiedi_import = None, True
    if "--import" in args:
        i = args.index("--import"); f_import = args[i + 1]; del args[i:i + 2]
    if "--no-import" in args:
        args.remove("--no-import"); chiedi_import = False
    interattivo = len(args) == 0 or len(args) == 1

    src = args[0] if args else scegli_file("Scegli l'export ASSET di MAINSIM", os.path.abspath(CARTELLA_EXPORT))
    print("Export usato:", os.path.abspath(src))
    try:
        fogli = openpyxl.load_workbook(src, read_only=True).sheetnames
    except Exception as e:
        sys.exit(f"Il file non si apre come Excel: {e}")
    if "ASSET" not in fogli:
        sys.exit(f"Il file scelto non contiene il foglio ASSET (fogli presenti: {', '.join(fogli)}). Serve l'export ASSET del Data Manager di MAINSIM.")

    out_dir = args[1] if len(args) > 1 else scegli_cartella()

    intest, righe = leggi_asset(src)
    for nome in COLONNE.values():
        if nome not in intest:
            sys.exit(f"Colonna obbligatoria mancante nell'export: '{nome}'")
    nodi = []
    for r in righe:
        rec = {k: testo(r.get(h)) for k, h in COLONNE.items()}
        if not rec["ms"].isdigit() or rec["st"] in ESCLUSI:
            continue
        nodi.append({k: v for k, v in rec.items() if v != ""})
    codici = {n["ms"] for n in nodi}
    for n in nodi:
        if n.get("prt") not in codici:
            n.pop("prt", None)

    if f_import is None and chiedi_import and interattivo and chiedi(
            "Verifiche dei nuovi asset",
            "Questo export viene dopo il caricamento in MAINSIM di un file IMPORT del censimento?\n\n"
            "Sì: scegli quel file IMPORT e ricollego le verifiche delle postazioni e degli asset creati nell'app.\n"
            "No: file dati senza ricollegamento."):
        f_import = scegli_file("Scegli il file IMPORT caricato in MAINSIM", leggi_conf().get("cartella_import") or CARTELLA_IMPORT, obbligatorio=False)
    mappa = {}
    if f_import:
        print("IMPORT usato:", os.path.abspath(f_import))
        salva_conf(cartella_import=os.path.dirname(os.path.abspath(f_import)))
        mappa, msg = calcola_mappa(f_import, nodi)
        print("\n".join(msg))

    dati = {
        "formato": "censimento-mainsim/1",
        "fonte": os.path.basename(src),
        "generato": datetime.datetime.now().isoformat(timespec="seconds"),
        "nodi": nodi,
    }
    if mappa:
        dati["mappa"] = mappa
        dati["mappa_da"] = os.path.basename(f_import)
    os.makedirs(out_dir, exist_ok=True)
    salva_conf(cartella_output=os.path.abspath(out_dir))
    nome = "dati_censimento_" + datetime.date.today().strftime("%Y%m%d") + ".json"
    dest = os.path.abspath(os.path.join(out_dir, nome))
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(dati, f, ensure_ascii=False, separators=(",", ":"))
    post = sum(1 for n in nodi if n.get("cls", "").startswith("Post"))
    print(f"\n{dest}\n{len(nodi)} nodi, di cui {post} postazioni, {os.path.getsize(dest) // 1024} KB")
    if interattivo:
        try:
            os.startfile(os.path.dirname(dest))
        except Exception:
            pass


if __name__ == "__main__":
    main()
