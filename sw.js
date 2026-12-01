/* Cache dell'app per l'uso offline in reparto. La versione la imposta tools/versione.py. */
const VERSIONE = "censimento-v29";
const FILE = ["./", "index.html", "styles.css", "app.js", "lib/zxing.min.js", "lib/zxing-wasm/index.js", "lib/zxing-wasm/zxing_reader.wasm", "manifest.webmanifest", "icon.svg", "icon-192.png", "icon-512.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(VERSIONE)
    .then((c) => Promise.all(FILE.map((f) => fetch(f, { cache: "no-cache" }).then((r) => r.ok && c.put(f, r)).catch(() => {}))))
    .then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((k) => Promise.all(k.filter((x) => x !== VERSIONE).map((x) => caches.delete(x)))).then(() => self.clients.claim()));
});
// Prima la rete, chiedendo sempre al server se il file è cambiato (GitHub Pages fa tenere i file 10 minuti);
// la copia salvata serve solo senza connessione.
self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname.endsWith("version.json")) return; // sempre dalla rete, mai dalla cache
  e.respondWith(fetch(e.request, { cache: "no-cache" })
    .then((r) => { if (r.ok) { const copia = r.clone(); caches.open(VERSIONE).then((c) => c.put(e.request, copia)); } return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match("index.html"))));
});
