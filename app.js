"use strict";
// Protocollo: github.com/WowkDigital/ACT1033_LED (MIT) e github.com/studiomooz/pannello-led.
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = (n) => `0000${n}-0000-1000-8000-00805f9b34fb`;
const SERVICES = [uuid("00fa"), uuid("fa00")];
const CHUNK = 180, SEGMENT = 4096;
// Ogni giro è una sola animazione lunga: il pannello la ripete da solo, anche se il telefono si allontana.
const EVENING = "Giro della serata", AFTER = "Giro degli auguri";
const NEW_YEAR = new Date(2027, 0, 1).getTime();
const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const gifs = Object.fromEntries([...DATA.items, ...DATA.hidden].map((i) => [i.name, bytes(i.gif)]));
const counts = Object.fromEntries(Object.entries(DATA.counts).map(([n, g]) => [n, bytes(g)]));

function say(text, bad = false) { $("status").textContent = text; $("status").classList.toggle("bad", bad); log(text); }
function log(text) {
  const lines = ($("log").textContent + new Date().toLocaleTimeString("it") + " " + text + "\n").split("\n");
  $("log").textContent = lines.slice(-200).join("\n");
}

// ---------- Messaggi
const CRC = new Uint32Array(256).map((_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n; });
function crc32(d) { let c = 0xffffffff; for (const b of d) c = CRC[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function gifMessages(gif) {
  // Due file identici di fila rovinano l'animazione salvata: 4 byte casuali dopo la fine.
  const file = new Uint8Array(gif.length + 4);
  file.set(gif); file.set(crypto.getRandomValues(new Uint8Array(4)), gif.length);
  const crc = crc32(file), out = [];
  for (let at = 0; at < file.length; at += SEGMENT) {
    const part = file.subarray(at, at + SEGMENT), m = new Uint8Array(15 + part.length), v = new DataView(m.buffer);
    v.setUint16(0, m.length, true); m[2] = 3; m[4] = at ? 2 : 0;
    v.setUint32(5, file.length, true); v.setUint32(9, crc, true); m[14] = 0x65; m.set(part, 15);
    out.push(m);
  }
  return out;
}

// ---------- Collegamento
let device = null, write = null, inbox = [], rate = 12000; // rate: byte al secondo, misurati a ogni invio
let queue = Promise.resolve();
const serial = (job) => { const run = queue.then(job); queue = run.catch(() => {}); return run; };
const limit = (p, ms, text) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error(text)), ms); })]).finally(() => clearTimeout(t)); };
const online = () => !!(write && device?.gatt.connected);

async function choose() {
  if (!navigator.bluetooth) throw new Error("Questo browser non può usare il Bluetooth: apri la pagina con Chrome su Android.");
  device = await navigator.bluetooth.requestDevice({ filters: [{ namePrefix: "LED_BLE" }], optionalServices: SERVICES });
  device.addEventListener("gattserverdisconnected", () => { write = null; log("collegamento chiuso"); refresh(); });
}
async function link() {
  if (online()) return;
  if (!device) throw new Error("Premi prima Collega e scegli il pannello.");
  try { await limit(setup(), 20000, "Il pannello non risponde. È acceso, vicino e libero da altre app?"); }
  catch (e) { drop(); throw e; }
  refresh();
}
async function setup() {
  const server = await device.gatt.connect();
  let service = null;
  for (const s of SERVICES) { try { service = await server.getPrimaryService(s); break; } catch { /* provo l'altro */ } }
  if (!service) throw new Error("Questo dispositivo usa un protocollo diverso.");
  const w = await service.getCharacteristic(uuid("fa02")), n = await service.getCharacteristic(uuid("fa03"));
  n.addEventListener("characteristicvaluechanged", (e) => { const v = e.target.value; inbox.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice()); });
  await n.startNotifications();
  write = w; inbox = [];
  const t = new Date();
  await put(Uint8Array.of(8, 0, 1, 0x80, t.getHours(), t.getMinutes(), t.getSeconds(), 0));
  await reply((d) => d[2] === 1 && d[3] === 0x80, 4000);
  await put(Uint8Array.of(4, 0, 5, 0x80));
  await reply((d) => d[2] === 5 && d[3] === 0x80, 2000);
}
function drop() { write = null; try { device?.gatt.disconnect(); } catch { /* già chiuso */ } refresh(); }
async function put(m) {
  for (let i = 0; i < m.length; i += CHUNK) {
    if (!write) throw new Error("Collegamento interrotto.");
    await write.writeValueWithoutResponse(m.slice(i, i + CHUNK));
  }
}
async function reply(test, ms) {
  for (const end = Date.now() + ms; ;) {
    while (inbox.length) { const d = inbox.shift(); if (test(d)) return d; }
    if (!write) throw new Error("Collegamento interrotto.");
    if (Date.now() > end) return null;
    await sleep(5);
  }
}
const command = (m) => serial(async () => { await link(); inbox = []; await put(m); return !!(await reply((d) => d.length === 5 && d[2] === m[2] && d[3] === m[3], 1500)); });

/** Con `at` l'ultimo blocco parte in quell'istante: il pannello cambia animazione solo quando lo riceve. */
const upload = (gif, at = 0, run = null) => serial(async () => {
  check(run);
  await link();
  const messages = gifMessages(gif), start = Date.now();
  try {
    for (let i = 0; i < messages.length; i++) {
      const last = i === messages.length - 1;
      if (last && at) { await until(at, run); log("ultimo blocco, scarto " + (Date.now() - at) + " ms"); }
      check(run);
      inbox = [];
      await put(messages[i]);
      const r = await reply((d) => d.length === 5 && d[2] === 3 && d[3] === 0 && (!last || d[4] === 3), 8000);
      if (!r) throw new Error("Il pannello non ha confermato l'invio.");
      if (!at && messages.length > 10) $("status").textContent = `Invio… ${Math.round((i + 1) / messages.length * 100)}%`;
    }
  } catch (e) { drop(); throw e; }
  if (!at) rate = Math.max(2000, gif.length / ((Date.now() - start) / 1000));
});

// ---------- Serata automatica
class Stopped extends Error {}
let party = null; // { stop, midnight, trial }
const check = (run) => { if (run?.stop) throw new Stopped(); };
async function until(t, run) { while (Date.now() < t) { check(run); await sleep(Math.min(200, Math.max(1, t - Date.now()))); } check(run); }

/** Invia un'animazione, insistendo finché arriva o finché non scade il tempo. */
async function deliver(name, end, run) {
  while (Date.now() < end) {
    try { await upload(gifs[name], 0, run); showing(name); return; }
    catch (e) {
      if (e instanceof Stopped) throw e;
      say(e.message + " Riprovo tra poco.", true);
      await until(Math.min(end, Date.now() + 8000), run);
    }
  }
}
/** Se un invio fallisce riprova con un conto più corto, sempre allineato alla mezzanotte. */
async function countDown(run) {
  const lead = settings.lead * 1000;
  for (;;) {
    const need = (n) => counts[n].length / rate * 1300 + 1500; // tempo d'invio stimato, con margine
    const left = run.midnight - Date.now() - lead;
    if (left < 3000 + need(3)) return false;
    try {
      say("Mi preparo per la mezzanotte…");
      await link();
      await until(run.midnight - lead - 10000 - need(10), run);
      const n = [10, 6, 3].find((n) => run.midnight - Date.now() - lead - n * 1000 >= need(n) - 300);
      if (!n) return false;
      await upload(counts[n], run.midnight - lead - n * 1000, run);
      showing("Conto alla rovescia");
      return true;
    } catch (e) {
      if (e instanceof Stopped) throw e;
      say(e.message + " Riprovo subito.", true);
      await sleep(400);
    }
  }
}
async function startParty(midnight = NEW_YEAR, trial = false) {
  if (party) return;
  const run = party = { stop: false, midnight, trial };
  refresh(); keepAwake();
  try {
    if (!device) await choose();
    await link();
    if (trial) run.midnight = Date.now() + 35000;
    else { await deliver(EVENING, midnight - 60000, run); await until(midnight - 60000, run); }
    if (Date.now() < run.midnight) {
      const ok = await countDown(run);
      await until(run.midnight + (ok ? (trial ? 8000 : 15000) : 0), run);
    }
    if (trial) { await upload(gifs["Buon 2027"], 0, run); showing("Buon 2027"); say("Prova finita. Lo zero era puntuale? Se no, regola l'anticipo."); }
    else {
      await deliver("Buon 2027", Infinity, run); // leggera: arriva prima che il conto ricominci da 10
      await deliver(AFTER, Infinity, run); say("Buon 2027! Il pannello continua da solo con gli auguri.");
    }
  } catch (e) {
    if (e instanceof Stopped) say("Serata automatica fermata."); else say(e.message, true);
  }
  party = null; refresh();
}

// Lo schermo deve restare acceso: con la pagina nascosta Android rallenta i tempi.
let wake = null;
async function keepAwake() { try { if (party && document.visibilityState === "visible") wake = await navigator.wakeLock.request("screen"); } catch (e) { log("schermo: " + e.message); } }
document.addEventListener("visibilitychange", keepAwake);

// ---------- Pagina
const settings = { lead: 2, bright: 60, ...JSON.parse(localStorage.getItem("pannello") || "{}") };
function showing(name) {
  say("Sul pannello: " + name);
  for (const b of $("grid").children) b.classList.toggle("on", b.dataset.name === name);
}
function refresh() {
  $("connect").textContent = online() ? "Scollega" : "Collega";
  $("connect").disabled = !!party;
  $("party").hidden = $("trial").hidden = !!party; $("stop").hidden = $("left").hidden = !party;
  $("leadText").textContent = settings.lead.toLocaleString("it", { minimumFractionDigits: 1 }) + " s";
  $("brightText").textContent = settings.bright + "%";
}
setInterval(() => {
  if (!party) return;
  const s = Math.max(0, Math.ceil((party.midnight - Date.now()) / 1000)), p = (n) => String(n).padStart(2, "0");
  $("left").textContent = s ? `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : "Buon 2027!";
}, 50);
const act = (job) => async () => { try { await job(); } catch (e) { if (e.name !== "NotFoundError") say(e.message, true); } refresh(); };

for (const { name, gif } of DATA.items) {
  const b = document.createElement("button"), img = new Image();
  img.src = "data:image/gif;base64," + gif; img.alt = "";
  b.dataset.name = name; b.append(img, name);
  b.onclick = act(async () => { if (!device) await choose(); say("Invio " + name + "…"); await upload(gifs[name]); showing(name); });
  $("grid").append(b);
}
$("connect").onclick = act(async () => {
  if (online()) { drop(); say("Scollegato."); return; }
  if (!device) await choose();
  say("Mi collego…"); await serial(link); say("Collegato a " + device.name + ".");
});
$("party").onclick = () => startParty();
$("trial").onclick = () => startParty(Date.now() + 35000, true);
$("stop").onclick = () => { if (party) party.stop = true; };
$("off").onclick = act(async () => say(await command(Uint8Array.of(5, 0, 7, 1, 0)) ? "Spento." : "Nessuna conferma dal pannello."));
$("on").onclick = act(async () => say(await command(Uint8Array.of(5, 0, 7, 1, 1)) ? "Acceso." : "Nessuna conferma dal pannello."));
for (const k of ["lead", "bright"]) {
  $(k).value = settings[k];
  $(k).oninput = () => { settings[k] = +$(k).value; localStorage.setItem("pannello", JSON.stringify(settings)); refresh(); };
}
$("bright").onchange = act(async () => { if (!device) return; await command(Uint8Array.of(5, 0, 4, 0x80, settings.bright)); say("Luminosità al " + settings.bright + "%."); });
refresh();
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
