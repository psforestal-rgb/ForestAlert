'use strict';
/**
 * ForestAlert – pasarela WhatsApp.
 *
 * Vincula SU cuenta de WhatsApp como "dispositivo vinculado" (igual que WhatsApp Web)
 * y expone una API HTTP local:
 *   GET  /health   -> { connected, me }
 *   GET  /groups   -> [{ id, subject, participants }]  (para obtener el JID del grupo)
 *   POST /send     -> { to: "<jid>|<número>", text: "..." }
 * Todas las rutas salvo /health exigen "Authorization: Bearer <WA_GATEWAY_TOKEN>".
 *
 * AVISO: usa una librería NO oficial (Baileys). WhatsApp puede restringir o
 * bloquear cuentas que automatizan mensajes. Úselo con moderación.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  Browsers,
} = require('@whiskeysockets/baileys');

const PORT = parseInt(process.env.WA_GATEWAY_PORT || '3000', 10);
const HOST = process.env.WA_GATEWAY_HOST || '127.0.0.1';
const TOKEN = process.env.WA_GATEWAY_TOKEN || '';
const AUTH_DIR = path.resolve(process.env.WA_AUTH_DIR || './auth');
const PAIRING_NUMBER = (process.env.WA_PAIRING_NUMBER || '').replace(/\D/g, '');
const MIN_DELAY_MS = parseInt(process.env.WA_MIN_DELAY_MS || '4000', 10);
const MAX_BODY = 64 * 1024;

if (TOKEN.length < 16) {
  console.error('Defina WA_GATEWAY_TOKEN con al menos 16 caracteres (p. ej. `openssl rand -hex 24`).');
  process.exit(1);
}

const logger = pino({ level: process.env.WA_LOG_LEVEL || 'warn' });
let sock = null;
let connected = false;
let pairingRequested = false;
let reconnectDelay = 2000;

async function connect() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch (e) {
    logger.warn({ err: e }, 'No se pudo consultar la versión de WhatsApp Web; se usa la por defecto');
  }
  sock = makeWASocket({
    ...(version ? { version } : {}),
    auth: state,
    logger,
    browser: Browsers.ubuntu('ForestAlert'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect, qr } = u;
    if (qr) {
      if (PAIRING_NUMBER && !state.creds.registered && !pairingRequested) {
        pairingRequested = true;
        try {
          const code = await sock.requestPairingCode(PAIRING_NUMBER);
          console.log(`\nCódigo de vinculación: ${code}\nWhatsApp > Dispositivos vinculados > Vincular con número de teléfono.\n`);
        } catch (e) {
          pairingRequested = false;
          console.error('No se pudo pedir código de vinculación:', e.message);
        }
      } else if (!PAIRING_NUMBER) {
        console.log('\nEscanee este QR en WhatsApp > Dispositivos vinculados > Vincular dispositivo:\n');
        qrcode.generate(qr, { small: true });
      }
    }
    if (connection === 'open') {
      connected = true;
      reconnectDelay = 2000;
      console.log(`WhatsApp conectado como ${sock.user && sock.user.id}`);
    } else if (connection === 'close') {
      connected = false;
      const code = lastDisconnect && lastDisconnect.error && lastDisconnect.error.output
        ? lastDisconnect.error.output.statusCode
        : undefined;
      if (code === DisconnectReason.loggedOut) {
        console.error('Sesión cerrada desde el teléfono. Borre la carpeta de autenticación y vuelva a vincular:', AUTH_DIR);
        process.exit(2);
      }
      console.warn(`Conexión cerrada (código ${code}); reconectando en ${reconnectDelay / 1000}s`);
      setTimeout(() => connect().catch((e) => console.error('Reconexión fallida:', e)), reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 5 * 60 * 1000);
    }
  });
}

// Cola secuencial con pausa mínima entre envíos (reduce riesgo de bloqueo).
let queue = Promise.resolve();
let lastSent = 0;
function enqueue(fn) {
  const run = queue.then(async () => {
    const wait = lastSent + MIN_DELAY_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      lastSent = Date.now();
    }
  });
  queue = run.catch(() => {});
  return run;
}

function toJid(to) {
  const t = String(to || '').trim();
  if (!t) throw new Error('"to" vacío');
  if (t.includes('@')) return t; // ya es JID: ...@g.us (grupo) o ...@s.whatsapp.net
  const digits = t.replace(/\D/g, '');
  if (digits.length < 8) throw new Error(`"to" no válido: ${t}`);
  return `${digits}@s.whatsapp.net`;
}

function authorized(req) {
  const h = req.headers['authorization'] || '';
  const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error('Cuerpo demasiado grande'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (e) {
        reject(new Error('JSON inválido'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, connected ? 200 : 503, { connected, me: connected && sock.user ? sock.user.id : null });
    }
    if (!authorized(req)) return send(res, 401, { error: 'no autorizado' });
    if (!connected) return send(res, 503, { error: 'WhatsApp no conectado' });

    if (req.method === 'GET' && url.pathname === '/groups') {
      const groups = await sock.groupFetchAllParticipating();
      return send(res, 200, Object.values(groups).map((g) => ({
        id: g.id,
        subject: g.subject,
        participants: (g.participants || []).length,
      })));
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      const body = await readJson(req);
      const text = String(body.text || '');
      if (!text.trim()) return send(res, 400, { error: '"text" vacío' });
      if (text.length > 60000) return send(res, 400, { error: '"text" demasiado largo' });
      const jid = toJid(body.to);
      const result = await enqueue(() => sock.sendMessage(jid, { text }));
      return send(res, 200, { ok: true, id: result && result.key ? result.key.id : null, to: jid });
    }
    return send(res, 404, { error: 'ruta no encontrada' });
  } catch (e) {
    logger.error({ err: e }, 'Error en petición');
    return send(res, 500, { error: e.message || String(e) });
  }
});

fs.mkdirSync(AUTH_DIR, { recursive: true });
connect().catch((e) => {
  console.error('No se pudo iniciar WhatsApp:', e);
  process.exit(1);
});
server.listen(PORT, HOST, () => console.log(`Pasarela WhatsApp escuchando en http://${HOST}:${PORT}`));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close();
    try { sock && sock.end(undefined); } catch (_) { /* nada */ }
    process.exit(0);
  });
}
