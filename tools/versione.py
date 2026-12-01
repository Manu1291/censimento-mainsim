"""Imposta il numero di versione dell'app in tutti i file che lo usano.

Uso:
    python -X utf8 tools/versione.py 6

Aggiorna: version.json, APP_VERSIONE in app.js, VERSIONE in sw.js, ?v= in index.html.
Da lanciare prima di ogni pubblicazione: senza numero nuovo i telefoni possono tenere la copia vecchia.
"""
import datetime
import json
import os
import re
import sys

BASE = os.path.join(os.path.dirname(__file__), "..")


def sostituisci(nome, schema, nuovo):
    p = os.path.join(BASE, nome)
    testo = open(p, encoding="utf-8").read()
    nuovo_testo, n = re.subn(schema, nuovo, testo)
    if n == 0:
        sys.exit(f"{nome}: segnaposto della versione non trovato ({schema})")
    open(p, "w", encoding="utf-8", newline="\n").write(nuovo_testo)
    print(f"{nome}: {n} sostituzioni")


def main():
    if len(sys.argv) != 2 or not sys.argv[1].isdigit():
        sys.exit(__doc__)
    v = sys.argv[1]
    data = datetime.date.today().strftime("%d/%m/%Y")
    with open(os.path.join(BASE, "version.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump({"versione": int(v), "data": data}, f)
    print("version.json:", v, data)
    sostituisci("app.js", r'const APP_VERSIONE = \{[^}]*\};', f'const APP_VERSIONE = {{ numero: {v}, data: "{data}" }};')
    sostituisci("sw.js", r'const VERSIONE = "censimento-v\d+";', f'const VERSIONE = "censimento-v{v}";')
    sostituisci("index.html", r'\?v=\d+', f"?v={v}")


if __name__ == "__main__":
    main()
