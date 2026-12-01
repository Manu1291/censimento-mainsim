# Censimento MAINSIM

Web app installabile (PWA) per verificare sul campo postazioni e asset registrati in MAINSIM, con lettura in diretta di barcode, QR e DataMatrix dalla fotocamera del telefono.

- I dati non sono nel repository: si importano sul telefono da un file JSON generato con `tools/crea_dati.py` a partire dall'export ASSET di MAINSIM, e restano solo sul dispositivo (IndexedDB).
- Le modifiche (verifiche, spostamenti, nuove postazioni e nuovi asset, correzioni di seriale/stato/anagrafica) si esportano in un file JSON da cui si prepara l'import MAINSIM.
- Lettura codici: zxing-cpp in WebAssembly (`lib/zxing-wasm`, zxing-wasm 3.1.5, licenza MIT; zxing-cpp Apache-2.0), che legge anche i codici invertiti (es. DataMatrix incisi chiari su plastica scura). Su Android prima il `BarcodeDetector` nativo; riserva ZXing JavaScript (`lib/zxing.min.js`, @zxing/library 0.21.3, Apache-2.0). Funziona anche con lettori barcode Bluetooth/USB, che scrivono nel campo codice.
