"""Crea il file dati per l'app Censimento a partire da un export ASSET di MAINSIM.

Uso:
    python -X utf8 crea_dati.py ["export.xlsx"] [cartella_output] [--import "IMPORT.xlsx"] [--no-import]

Senza argomenti si aprono le finestre per scegliere:
  1. l'export ASSET di MAINSIM (parte da MAINSIM\\File Data Manager\\EXPORT);
  2. la cartella dove salvare il file dati (propone l'ultima usata).

Poi, senza domande, cerca i file IMPORT del censimento già caricati in MAINSIM, per non perdere le
verifiche fatte sulle postazioni e sugli asset creati nell'app. Nell'app hanno un codice provvisorio
(N-...); MAINSIM, all'import, assegna i codici _ms_code veri in sequenza, nello stesso ordine delle
righe INSERIRE. Il tool esamina gli *.xlsx con "import" nel nome in "Piani gestione macchine critiche"
e in tutte le sue sottocartelle tranne backup (#OLD, Export applicazione, ...): scarta quelli senza righe INSERIRE e quelli che non corrispondono ai codici nuovi
dell'export (padre di ogni riga), e per i buoni usa il "MODIFICHE UNITE ....json" da cui sono nati.
La corrispondenza codice provvisorio -> codice MAINSIM va nel file dati come "mappa"; l'app la usa
per ricollegare le verifiche, anche se in MAINSIM la descrizione è stata cambiata.
--import forza un solo file IMPORT, --no-import salta la ricerca.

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
import warnings

import openpyxl

# Avvisi innocui di openpyxl sugli export MAINSIM (stile mancante, convalida dati): non sono errori.
warnings.filterwarnings("ignore", module="openpyxl")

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
    "tpl": "Template etichetta",   # serve all'app per riconoscere i master (anomalia PN)
}
FACOLTATIVE = {"Template etichetta"}   # assente negli export più vecchi: si va avanti senza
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




def leggi_asset(percorso):
    """Righe del foglio ASSET come dizionari {intestazione: valore}, nell'ordine del file."""
    ws = openpyxl.load_workbook(percorso, read_only=True, data_only=True)["ASSET"]
    righe = ws.iter_rows(values_only=True)
    intest = [testo(c) for c in next(righe)]
    return intest, [dict(zip(intest, r)) for r in righe]


# ---------- corrispondenza codici provvisori dell'app -> codici MAINSIM ----------

def cartelle_import():
    """Dove cercare i file IMPORT e i MODIFICHE UNITE: "Piani gestione macchine critiche" con tutte
    le sottocartelle (#OLD, Export applicazione, ...), tranne i backup."""
    return [CARTELLA_IMPORT] if os.path.isdir(CARTELLA_IMPORT) else []


def cerca_file(cartelle, schema):
    out = set()
    for c in cartelle:
        for f in glob.glob(os.path.join(glob.escape(c), "**", schema), recursive=True):
            parti = {x.lower() for x in os.path.relpath(f, c).split(os.sep)[:-1]}
            if "backup" not in parti and not os.path.basename(f).startswith("~$"):
                out.add(os.path.abspath(f))
    return sorted(out)


def stato_finale(unione):
    """Codice provvisorio N-... -> {t, prt} dopo le modifiche e gli spostamenti registrati nel file unito."""
    st = {}
    for m in unione.get("modifiche", []):
        t = m.get("tipo")
        if t in ("nuova_postazione", "nuovo_asset"):
            st[m["ms"]] = {"tipo": t, **(m.get("dati") or {})}
        elif m.get("ms") in st:
            if t == "modifica":
                st[m["ms"]].update(m.get("campi") or {})
            elif t in ("sposta", "dismissione") and m.get("a"):
                st[m["ms"]]["prt"] = m["a"]
    return st


def tpl_da_unione(unione, st):
    """Codice CENSnnn -> codice provvisorio N-..., con la stessa regola di unisci_modifiche.py:
    prima le nuove postazioni, poi i nuovi asset, ciascuno nell'ordine di creazione."""
    if unione.get("nuovi_tpl"):   # scritto da unisci_modifiche.py dal 2026-12-03
        return {cens: n for n, cens in unione["nuovi_tpl"].items()}
    ordine = [k for k, v in st.items() if v["tipo"] == "nuova_postazione"] + [k for k, v in st.items() if v["tipo"] == "nuovo_asset"]
    return {f"CENS{i:03d}": ms for i, ms in enumerate(ordine, start=1)}


def carica_unioni(cartelle):
    out = []
    for f in cerca_file(cartelle, "MODIFICHE UNITE*.json"):
        try:
            u = json.load(open(f, encoding="utf-8"))
        except Exception:
            continue
        if u.get("formato") != "censimento-mainsim-unione/1":
            continue
        st = stato_finale(u)
        out.append({"file": f, "tpl": tpl_da_unione(u, st), "st": st})
    return out


def leggi_import(f):
    """Righe INSERIRE e codici dell'export di partenza; None se il file non è un IMPORT del censimento."""
    try:
        if "ASSET" not in openpyxl.load_workbook(f, read_only=True).sheetnames:
            return None
        intest, righe = leggi_asset(f)
    except Exception:
        return None
    if any(h not in intest for h in ("_action", "_ms_code", "_ms_prt_code", "_tpl_code", "_tpl_prt_code")):
        return None
    ins = [r for r in righe if testo(r["_action"]).upper() == "INSERIRE" and testo(r["_tpl_code"])]
    base = {codice(r["_ms_code"]) for r in righe} - {""}
    if not ins or not base:
        return None
    return {"file": f, "ins": ins, "base": base, "massimo": max(int(x) for x in base)}


def scegli_unione(imp, unioni):
    """Il file di modifiche unite da cui è nato l'IMPORT: stesso numero di righe nuove, e per ogni riga
    CENSnnn la stessa descrizione o lo stesso padre del nodo provvisorio corrispondente."""
    meglio, punti_max = None, 0
    for u in unioni:
        tpl = u["tpl"]
        if len(tpl) != len(imp["ins"]):
            continue
        inv = {v: k for k, v in tpl.items()}   # N-... -> CENS
        punti = 0
        for r in imp["ins"]:
            d = u["st"].get(tpl.get(testo(r["_tpl_code"])), {})
            prt = d.get("prt", "")
            prt = inv.get(prt, prt)   # padre nuovo -> il suo CENS
            if testo(r.get("Descrizione breve")).upper() == testo(d.get("t")).upper() or prt in (codice(r["_ms_prt_code"]), testo(r["_tpl_prt_code"])):
                punti += 1
        if punti > punti_max:
            meglio, punti_max = u, punti
    if meglio and punti_max >= 0.8 * len(imp["ins"]):
        return meglio
    return None


def mappa_da_import(imp, u, nodi_export):
    """({N-...: ms MAINSIM}, esito, dettagli). Mappa vuota se i controlli non tornano."""
    ins = imp["ins"]
    # MAINSIM numera le righe nuove in sequenza, nell'ordine in cui stanno nel file IMPORT
    nuovi_ms = sorted((n for n in nodi_export if n["ms"] not in imp["base"] and int(n["ms"]) > imp["massimo"]), key=lambda n: int(n["ms"]))
    if len(nuovi_ms) < len(ins):
        return {}, f"non ancora caricato in MAINSIM ({len(ins)} righe INSERIRE, nell'export solo {len(nuovi_ms)} codici nuovi)", []
    cens_ms = {testo(r["_tpl_code"]): n["ms"] for r, n in zip(ins, nuovi_ms)}
    ok, diversi = 0, []
    for r, n in zip(ins, nuovi_ms):
        atteso = codice(r["_ms_prt_code"]) or cens_ms.get(testo(r["_tpl_prt_code"]), "")
        if n.get("prt", "") == atteso:
            ok += 1
        else:
            diversi.append(f"    {testo(r['_tpl_code'])} '{testo(r.get('Descrizione breve'))}' -> {n['ms']} '{n.get('t', '')}': padre {n.get('prt', '-')} invece di {atteso or '-'}")
    if ok < 0.8 * len(ins):
        return {}, f"non corrisponde ai codici dell'export (padre atteso solo per {ok} righe su {len(ins)})", []
    if u is None:
        return {}, f"corrisponde all'export ma non trovo il suo 'MODIFICHE UNITE ....json'", []
    mappa = {u["tpl"][c]: ms for c, ms in cens_ms.items() if c in u["tpl"]}
    esito = f"{len(mappa)} nuovi ricollegati (codici {nuovi_ms[0]['ms']}–{nuovi_ms[len(ins) - 1]['ms']}, modifiche unite: {os.path.basename(u['file'])})"
    if diversi:
        diversi.insert(0, f"    {len(diversi)} con padre diverso dall'IMPORT (spostati dopo in MAINSIM?), collegati lo stesso:")
    return mappa, esito, diversi


def cerca_mappa(nodi_export, forzato=None):
    """Esamina i file IMPORT (o solo quello indicato) e unisce le corrispondenze di tutti quelli già caricati."""
    cartelle = cartelle_import()
    if forzato:
        files = [forzato]
        cartelle = [os.path.dirname(os.path.abspath(forzato))] + cartelle
    else:
        files = [f for f in cerca_file(cartelle, "*.xlsx") if "import" in os.path.basename(f).lower()]
    unioni = carica_unioni(cartelle)
    print(f"\nRicerca dei file IMPORT del censimento in {'; '.join(cartelle)} e sottocartelle (tranne backup): "
          f"{len(files)} file IMPORT, {len(unioni)} file MODIFICHE UNITE")
    mappa, usati, conflitti = {}, [], set()
    for f in files:
        imp = leggi_import(f)
        nome = os.path.relpath(f, CARTELLA_IMPORT) if f.lower().startswith(CARTELLA_IMPORT.lower()) else f
        if not imp:
            print(f"  - {nome}: nessuna riga INSERIRE, non serve")
            continue
        m, esito, dettagli = mappa_da_import(imp, scegli_unione(imp, unioni), nodi_export)
        print(f"  {'+' if m else '-'} {nome}: {esito}")
        for d in dettagli:
            print(d)
        if m:
            usati.append(os.path.basename(f))
            for k, v in m.items():
                if k in mappa and mappa[k] != v:
                    conflitti.add(k)
                mappa.setdefault(k, v)
    for k in conflitti:
        mappa.pop(k, None)
    if conflitti:
        print(f"  ATTENZIONE: {len(conflitti)} nuovi collegati a codici diversi da due IMPORT: lasciati fuori ({', '.join(sorted(conflitti))})")
    print(f"Totale: {len(mappa)} postazioni/asset creati nell'app ricollegati ai codici MAINSIM." if mappa else
          "Nessun ricollegamento: nessun IMPORT del censimento risulta caricato in questo export.")
    return mappa, usati


def main():
    args = sys.argv[1:]
    f_import, no_import = None, False
    if "--import" in args:
        i = args.index("--import"); f_import = args[i + 1]; del args[i:i + 2]
    if "--no-import" in args:
        args.remove("--no-import"); no_import = True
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
        if nome not in intest and nome not in FACOLTATIVE:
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

    mappa, usati = ({}, []) if no_import else cerca_mappa(nodi, f_import)

    dati = {
        "formato": "censimento-mainsim/1",
        "fonte": os.path.basename(src),
        "generato": datetime.datetime.now().isoformat(timespec="seconds"),
        "nodi": nodi,
    }
    if mappa:
        dati["mappa"] = mappa
        dati["mappa_da"] = usati
    os.makedirs(out_dir, exist_ok=True)
    if interattivo:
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
