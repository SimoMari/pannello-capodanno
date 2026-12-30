"use strict";
// Pagina dei film: usa lo stesso invio della pagina della serata, copiato da ../app.js.
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = (n) => `0000${n}-0000-1000-8000-00805f9b34fb`;
const SERVICES = [uuid("00fa"), uuid("fa00")];
const CHUNK = 180, SEGMENT = 4096;
function say(text, bad = false) { $("status").textContent = text; $("status").classList.toggle("bad", bad); log(text); }
function log(text) {
  const lines = ($("log").textContent + new Date().toLocaleTimeString("it") + " " + text + "\n").split("\n");
  $("log").textContent = lines.slice(-200).join("\n");
}

const check = () => {};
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

// ---------- Pagina
let busy = false;
function refresh() { for (const b of $("grid").children) b.disabled = busy || !b.gif; }
async function send(b) {
  if (busy) return;
  let wake = null;
  try {
    if (!device) await choose();
    busy = true; refresh();
    say("Mi collego al pannello…");
    try { wake = await navigator.wakeLock.request("screen"); } catch { /* va bene anche senza */ }
    await serial(link);
    say("Invio " + b.dataset.name + "… tieni aperta questa pagina.");
    await upload(b.gif);
    for (const o of $("grid").children) o.classList.toggle("on", o === b);
    say("Sul pannello: " + b.dataset.name + ". Ho già scollegato il telefono.");
  } catch (e) { if (e.name !== "NotFoundError") say(e.message, true); }
  if (online()) drop(); // il pannello resta libero per la pagina della serata
  wake?.release().catch(() => {});
  busy = false; refresh();
}
for (const b of $("grid").children) {
  b.onclick = () => send(b);
  fetch(b.dataset.file).then((r) => { if (!r.ok) throw new Error(); return r.arrayBuffer(); })
    .then((d) => { b.gif = new Uint8Array(d); b.querySelector("img").src = URL.createObjectURL(new Blob([d], { type: "image/gif" })); refresh(); })
    .catch(() => say("Non riesco a caricare " + b.dataset.name + ". Controlla Internet e ricarica la pagina.", true));
}
refresh();
