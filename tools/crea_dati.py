"""Crea il file dati per l'app Censimento a partire da un export ASSET di MAINSIM.

Uso:
    python -X utf8 crea_dati.py ["percorso\\export.xlsx"] [cartella_output]

Senza percorso apre la finestra di scelta file, posizionata su MAINSIM\\File Data Manager\\EXPORT.
Le colonne vengono trovate per intestazione (riga 1), mai per posizione.
Il file prodotto contiene dati aziendali: si importa sul telefono e NON va pubblicato
(la cartella dati/ è esclusa da git).
"""
import datetime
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


def testo(v):
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    return str(v).strip()


CARTELLA_EXPORT = os.path.join(os.path.dirname(__file__), "..", "..", "MAINSIM", "File Data Manager", "EXPORT")


def scegli_file():
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    percorso = filedialog.askopenfilename(
        title="Scegli l'export ASSET di MAINSIM",
        initialdir=os.path.abspath(CARTELLA_EXPORT) if os.path.isdir(CARTELLA_EXPORT) else None,
        filetypes=[("Excel", "*.xlsx"), ("Tutti i file", "*.*")],
    )
    root.destroy()
    if not percorso:
        sys.exit("Nessun file scelto: operazione annullata.")
    return percorso


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else scegli_file()
    print("Export usato:", os.path.abspath(src))
    try:
        fogli = openpyxl.load_workbook(src, read_only=True).sheetnames
    except Exception as e:
        sys.exit(f"Il file non si apre come Excel: {e}")
    if "ASSET" not in fogli:
        sys.exit(f"Il file scelto non contiene il foglio ASSET (fogli presenti: {', '.join(fogli)}). Serve l'export ASSET del Data Manager di MAINSIM.")
    out_dir = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), "..", "dati")
    ws = openpyxl.load_workbook(src, read_only=True, data_only=True)["ASSET"]
    righe = ws.iter_rows(values_only=True)
    intest = [testo(c) for c in next(righe)]
    idx = {}
    for chiave, nome in COLONNE.items():
        if nome not in intest:
            sys.exit(f"Colonna obbligatoria mancante nell'export: '{nome}'")
        idx[chiave] = intest.index(nome)
    nodi = []
    for r in righe:
        rec = {k: testo(r[i]) if i < len(r) else "" for k, i in idx.items()}
        if not rec["ms"].isdigit() or rec["st"] in ESCLUSI:
            continue
        nodi.append({k: v for k, v in rec.items() if v != ""})
    codici = {n["ms"] for n in nodi}
    for n in nodi:
        if n.get("prt") not in codici:
            n.pop("prt", None)
    dati = {
        "formato": "censimento-mainsim/1",
        "fonte": os.path.basename(src),
        "generato": datetime.datetime.now().isoformat(timespec="seconds"),
        "nodi": nodi,
    }
    os.makedirs(out_dir, exist_ok=True)
    nome = "dati_censimento_" + datetime.date.today().strftime("%Y%m%d") + ".json"
    dest = os.path.abspath(os.path.join(out_dir, nome))
    with open(dest, "w", encoding="utf-8") as f:
        json.dump(dati, f, ensure_ascii=False, separators=(",", ":"))
    post = sum(1 for n in nodi if n.get("cls", "").startswith("Post"))
    print(f"{dest}\n{len(nodi)} nodi, di cui {post} postazioni, {os.path.getsize(dest) // 1024} KB")


if __name__ == "__main__":
    main()
