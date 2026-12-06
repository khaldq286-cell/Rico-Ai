require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");
const pino = require("pino");
const baileys = require("@whiskeysockets/baileys");
const database = require("./database/database");

const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = baileys;

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || __dirname;
const SESSION_DIR = path.join(DATA_DIR, "sessions");
const PAIRING_TIMEOUT_MS = 120000;
const MAX_RECONNECTS = 5;
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const ADMIN_CODE = process.env.RICO_ADMIN_ACTIVATION_CODE;
const ADMIN_HASH = ADMIN_CODE ? crypto.createHash("sha256").update(ADMIN_CODE).digest() : null;
const currentAdminHash = () => (db.adminPasswordHash ? Buffer.from(db.adminPasswordHash, "hex") : ADMIN_HASH);
const PERIODS = { d: 864e5, w: 7 * 864e5, m: 30 * 864e5, y: 365 * 864e5 };
const AI_SYSTEM = "أنت SHADOW AI، مساعد لمنصة SHADOW BOT. اتكلم عربي عادي زي الكلام اليومي بين الناس، بجمل قصيرة وواضحة. رد دايماً برسالة واحدة متصلة، من غير تقسيم لرسايل أو مقدمات طويلة، ومن غير قوائم إلا لو المستخدم طلبها. ساعد في تنصيب البوت وحل مشاكل الربط، ولو السؤال خارج الموضوع ساعد بقدر المستطاع.";

if (!ADMIN_CODE) {
  console.error("RICO_ADMIN_ACTIVATION_CODE is missing");
  process.exit(1);
}

fs.mkdirSync(SESSION_DIR, { recursive: true });

const logger = pino({ level: "silent" });
const db = database.load();
db.commands ||= {};
db.bannedUsers ||= [];
db.announcements ||= [];
db.support ||= [];
global.db = db;
global.saveDB = () => saveDatabase();

const sessions = new Map();   // phone -> { sock, status, reconnects, pairTimer }
const adminTokens = new Map(); // token -> expiresAt

/* ================= helpers ================= */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const cleanPhone = v => String(v || "").replace(/\D/g, "").replace(/^0+/, "");
const isValidPhone = p => /^\d{7,15}$/.test(p);
const sessionPath = phone => path.join(SESSION_DIR, phone);
const isLinked = phone => sessions.get(phone)?.status === "linked";
const connectedCount = () => [...sessions.values()].filter(s => s.status === "linked").length;
const effectiveLimit = () => Math.max(0, db.installLimit + db.installAdjust);

let saveTimer = null;
function saveDatabase() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushDatabase, 500);
}
function flushDatabase() {
  clearTimeout(saveTimer);
  saveTimer = null;
  try { database.save(db); } catch (e) { console.error("DB SAVE ERROR", e.message); }
}

function audit(action, detail = "") {
  db.audit ||= [];
  db.audit.push({ action, detail, at: new Date().toISOString() });
  if (db.audit.length > 500) db.audit.splice(0, db.audit.length - 500);
  saveDatabase();
}

// منع احتساب نفس الرسالة أكتر من مرة
const seenMsgIds = new Map();
function firstTimeSeen(id) {
  if (!id) return true;
  const now = Date.now();
  for (const [k, t] of seenMsgIds) if (now - t > 10 * 60e3) seenMsgIds.delete(k);
  if (seenMsgIds.has(id)) return false;
  seenMsgIds.set(id, now);
  return true;
}

function recordCommand(cmd) {
  if (!cmd) return;
  const list = (db.commands[cmd] ||= []);
  list.push(Date.now());
  if (list.length > 1000) list.splice(0, list.length - 1000);
  saveDatabase();
}

function getCookie(req, name) {
  const m = (req.headers.cookie || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}

function isSecure(req) {
  return req.secure || req.headers["x-forwarded-proto"] === "https";
}

/* ================= تنصيب من الواتساب ================= */

async function requestPairing(phone) {
  await startSession(phone, "pending");
  await sleep(2500);
  const s = sessions.get(phone)?.sock;
  if (!s) throw new Error("session lost");
  const code = await s.requestPairingCode(phone);
  const current = sessions.get(phone);
  if (current?.sock === s) {
    current.pairTimer = setTimeout(() => {
      if (sessions.get(phone)?.status !== "linked") {
        db.failedConnections++;
        saveDatabase();
        destroySession(phone, true);
      }
    }, PAIRING_TIMEOUT_MS);
  }
  return code;
}

/* ================= ردود البوت + الأوامر من plugins ================= */

const plugins = require("./lib/plugins");

const MENU_IMAGE = path.join(__dirname, "public", "menu.png");
const MENU_TEXT = [
  "ꕤ 𝐒𝐇𝐀𝐃𝐎𝐖 𝐁𝐎𝐓 ꕤ",
  "",
  "◦•●◉✿ حـالة الاتـصال: ✅ شغال ✿◉●•◦",
  "◦•●◉✿ المــستخدم: @𝐒𝐇𝐀𝐃𝐎𝐖 • 𝐁𝐎𝐓 ✿◉●•◦",
  "◦•●◉✿ المطـور: 𝑺𝑯𝑨𝑫𝑶𝑾 ✿◉●•◦",
  "",
  "╭━─━─━─━─━─━─━╮",
  "│ اضـغـط الـزرار واخـتار قـسـم │",
  "╰━─━─━─━─━─━─━╯",
].join("\n");
const SECTIONS = [
  { id: "sec_admin", label: "الادمن", category: "admins" },
  { id: "sec_stickers", label: "الاستيكر", category: "stickers" },
  { id: "sec_games", label: "العاب", category: "games" },
  { id: "sec_ai", label: "الذكاء", category: "ai" },
];
const PAGE1 = [SECTIONS[0], SECTIONS[1], { id: "menu_next", label: "المزيد" }];
const PAGE2 = [SECTIONS[2], SECTIONS[3], { id: "menu_back", label: "رجوع" }];
const buttonsFor = page => page.map(b => ({ buttonId: b.id, buttonText: { displayText: b.label }, type: 1 }));
const SIMPLE_REPLIES = {
  "السلام عليكم": "وعليكم السلام",
  "سلام عليكم": "وعليكم السلام",
  "بوت": "اسمي شادو بوت",
};
const SECTION_SOON = [".اسلام"];
const CHANNEL_INVITE = process.env.CHANNEL_INVITE || "0029VbEATWdHgZWfwMtoip0V";
let CHANNEL_JID = process.env.CHANNEL_JID || "";   // بيتملى تلقائياً من رابط الدعوة
const CHANNEL_NAME = process.env.CHANNEL_NAME || "";
const forwarded = () => (CHANNEL_JID ? {
  contextInfo: {
    isForwarded: true,
    forwardingScore: 999,
    forwardedNewsletterMessageInfo: { newsletterJid: CHANNEL_JID, newsletterName: CHANNEL_NAME, serverMessageId: 1 },
  },
} : {});

async function resolveChannel(sock) {
  if (CHANNEL_JID) return;
  try {
    const meta = await sock.newsletterMetadata("invite", CHANNEL_INVITE);
    CHANNEL_JID = meta.id;
    console.log("CHANNEL JID", CHANNEL_JID);
  } catch (e) {
    console.error("CHANNEL LOOKUP FAILED", e.message);
  }
}

const botApi = {
  cleanPhone, isValidPhone, isLinked, effectiveLimit, requestPairing, forwarded,
  hasSession: phone => sessions.has(phone),
  sessionCount: () => sessions.size,
  isMaintenance: () => !!db.maintenance,
  isBanned: phone => db.bannedUsers.includes(phone),
  recordFailure: () => { db.failedConnections++; saveDatabase(); },
};

const pluginsReady = plugins.loadAll()
  .then(r => console.log("PLUGINS OK", r.ok.length, "FAILED", r.failed.length))
  .catch(e => console.error("PLUGINS ERROR", e.message));

async function sendMenu(sock, raw, page) {
  const jid = raw.key.remoteJid;
  const opts = { quoted: raw };
  let image = null;
  try {
    image = await Promise.race([
      sock.profilePictureUrl(raw.key.participant || jid, "image"),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000)),
    ]);
  } catch {}
  try {
    if (image) {
      return await sock.sendMessage(jid, { image: { url: image }, caption: MENU_TEXT, footer: "ꕤ SHADOW ꕤ", buttons: buttonsFor(page), headerType: 4, ...forwarded() }, opts);
    }
    return await sock.sendMessage(jid, { text: MENU_TEXT, footer: "ꕤ SHADOW ꕤ", buttons: buttonsFor(page), headerType: 1, ...forwarded() }, opts);
  } catch (e) {
    console.error("MENU BUTTONS ERROR", e.message);
    return sock.sendMessage(jid, { text: MENU_TEXT + "\n\nاكتب .ادمن لقسم الادمن", ...forwarded() }, opts);
  }
}

async function handleMessage(sock, raw, text) {
  const jid = raw.key.remoteJid;
  const opts = { quoted: raw };

  // ضغطة زرار: قسم أو تنقل بين الصفحات
  const buttonId = raw.message?.buttonsResponseMessage?.selectedButtonId;
  if (buttonId) {
    if (buttonId === "menu_next") return sendMenu(sock, raw, PAGE2);
    if (buttonId === "menu_back") return sendMenu(sock, raw, PAGE1);
    const sec = SECTIONS.find(s => s.id === buttonId);
    if (sec) {
      await pluginsReady;
      const list = plugins.listCommands(sec.category).map(n => `⦑ ⦂ .${n}`).join("\n");
      return sock.sendMessage(jid, { text: `*⪩ قسم ${sec.label} ↯ •*\n\n${list || "قريباً ✨"}`, ...forwarded() }, opts);
    }
    return;
  }

  const t = text.replace(/\s+/g, " ").trim();
  if (!t) return;

  if (SIMPLE_REPLIES[t]) {
    return sock.sendMessage(jid, { text: SIMPLE_REPLIES[t] }, opts);
  }

  await resolveChannel(sock);

  if (["اوامر", ".اوامر", "شادو", ".شادو", "شادو بوت", ".شادو بوت"].includes(t.toLowerCase())) {
    return sendMenu(sock, raw, PAGE1);
  }

  if (t === ".ادمن") {
    await pluginsReady;
    const list = plugins.listCommands("admins").join("\n");
    return sock.sendMessage(jid, { text: "قسم الادمن\n" + list }, opts);
  }

  if (SECTION_SOON.includes(t.toLowerCase())) {
    return sock.sendMessage(jid, { text: `قسم ${t} قيد التجهيز، قريباً ✨` }, opts);
  }

  await pluginsReady;
  await plugins.dispatch(sock, raw, t, botApi);
}

/* ================= WhatsApp sessions ================= */

async function createSocket(phone) {
  const { state, saveCreds } = await useMultiFileAuthState(sessionPath(phone));
  const sock = makeWASocket({
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger)
    },
    logger,
    browser: ["Ubuntu", "Chrome", "22.0.04"],
    printQRInTerminal: false,
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const raw of messages) {
      if (raw.key.fromMe) continue;
      if (!firstTimeSeen(raw.key.id)) continue;
      const jid = raw.key.remoteJid;
      if (!jid || jid === "status@broadcast") continue;
      const text = (raw.message?.conversation || raw.message?.extendedTextMessage?.text || raw.message?.buttonsResponseMessage?.selectedButtonId || "").trim();
      if (text.startsWith(".") || text.startsWith("!")) {
        recordCommand(text.split(/\s+/)[0].slice(1).toLowerCase());
      }
      handleMessage(sock, raw, text).catch(e => console.error("MESSAGE ERROR", e.message));
    }
  });

  return sock;
}

function attachConnectionEvents(phone, sock) {
  sock.ev.on("connection.update", update => {
    const current = sessions.get(phone);
    if (!current || current.sock !== sock) return; // socket قديم، نتجاهله

    const { connection, lastDisconnect } = update;
    const statusCode = lastDisconnect?.error?.output?.statusCode;

    console.log("CONNECTION UPDATE", JSON.stringify({
      phone,
      connection,
      statusCode,
      message: lastDisconnect?.error?.message
    }));

    if (connection === "open") {
      current.status = "linked";
      current.reconnects = 0;
      clearTimeout(current.pairTimer);
      db.totalConnections++;
      saveDatabase();
      console.log("LINKED", phone);
      return;
    }

    if (connection === "close") {
      if (statusCode === DisconnectReason.loggedOut) {
        console.log("LOGGED OUT", phone);
        if (current.status === "pending") db.failedConnections++;
        destroySession(phone, true);
        saveDatabase();
        return;
      }

      if (current.reconnects >= MAX_RECONNECTS) {
        console.log("RECONNECT LIMIT", phone);
        db.failedConnections++;
        destroySession(phone, false);
        saveDatabase();
        return;
      }

      const delay = Math.min(2000 * 2 ** current.reconnects, 30000);
      setTimeout(() => {
        const now = sessions.get(phone);
        if (!now || now.sock !== sock) return;
        startSession(phone, now.status, now.reconnects + 1).catch(e =>
          console.error("RECONNECT ERROR", phone, e.message)
        );
      }, delay);
    }
  });
}

async function startSession(phone, status = "pending", reconnects = 0) {
  const sock = await createSocket(phone);
  const previous = sessions.get(phone);
  if (previous?.pairTimer) clearTimeout(previous.pairTimer);

  sessions.set(phone, { sock, status, reconnects, pairTimer: null });
  attachConnectionEvents(phone, sock);

  try { previous?.sock?.end(undefined); } catch {}
  return sessions.get(phone);
}

function destroySession(phone, removeFiles) {
  const entry = sessions.get(phone);
  if (entry) {
    clearTimeout(entry.pairTimer);
    sessions.delete(phone);
    try { entry.sock?.end(undefined); } catch {}
  }
  if (removeFiles) {
    fs.rmSync(sessionPath(phone), { recursive: true, force: true });
  }
}

async function restoreAllSessions() {
  for (const name of fs.readdirSync(SESSION_DIR)) {
    const phone = cleanPhone(name);
    if (!isValidPhone(phone) || phone !== name) continue;
    if (!fs.existsSync(path.join(sessionPath(phone), "creds.json"))) continue;
    try {
      await startSession(phone, "pending");
      console.log("RESTORED", phone);
    } catch (e) {
      console.error("RESTORE ERROR", phone, e.message);
    }
  }
}

/* ================= app ================= */

const app = express();
app.use(express.json({ limit: "100kb" }));

// CORS عشان الصفحة لو على دومين تاني
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// ملفات الواجهة (CSS / JS / صور) من فولدر public
app.use(express.static(path.join(__dirname, "public")));

// الصفحة الرئيسية: public/index.html
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

function requireAdmin(req, res, next) {
  const token = getCookie(req, "rico_admin");
  const exp = token && adminTokens.get(token);
  if (!exp || exp < Date.now()) {
    if (token) adminTokens.delete(token);
    return res.status(401).json({ message: "سجل دخول من جديد" });
  }
  next();
}

setInterval(() => {
  const now = Date.now();
  for (const [token, exp] of adminTokens) if (exp < now) adminTokens.delete(token);
}, 60 * 60 * 1000);

/* ----- عام ----- */

app.get("/api/health", (req, res) => {
  res.json({ ok: true, uptime: Math.round(process.uptime()), sessions: sessions.size });
});

app.get("/api/public", (req, res) => {
  res.json({ maintenance: db.maintenance, available: Math.max(0, effectiveLimit() - sessions.size) });
});

app.get("/api/stats", (req, res) => {
  res.json({ users: connectedCount() });
});

app.get("/api/status", (req, res) => {
  const phone = cleanPhone(req.query.number);
  res.json({ linked: isValidPhone(phone) && isLinked(phone) });
});

app.get("/api/pair/status", (req, res) => {
  const phone = cleanPhone(req.query.number);
  res.json({ linked: isValidPhone(phone) && isLinked(phone) });
});

app.post("/api/pair", async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone || req.body?.number);
    if (!isValidPhone(phone)) {
      return res.status(400).json({ success: false, message: "الرقم غير صحيح" });
    }
    if (db.maintenance) {
      return res.status(503).json({ success: false, message: "السيرفر في وضع الصيانة حالياً" });
    }
    if (db.bannedUsers.includes(phone)) {
      return res.status(403).json({ success: false, message: "الرقم محظور" });
    }
    if (isLinked(phone)) {
      return res.status(409).json({ success: false, message: "الرقم مرتبط بالفعل" });
    }
    if (!sessions.has(phone) && sessions.size >= effectiveLimit()) {
      return res.status(429).json({ success: false, message: "وصلنا للحد الأقصى من التنصيبات" });
    }

    await startSession(phone, "pending");
    await sleep(2500);

    const sock = sessions.get(phone)?.sock;
    if (!sock) throw new Error("session lost");

    const code = await sock.requestPairingCode(phone);
    console.log("PAIR CODE GENERATED", phone, code);

    const current = sessions.get(phone);
    if (current?.sock === sock) {
      current.pairTimer = setTimeout(() => {
        if (sessions.get(phone)?.status !== "linked") {
          console.log("PAIR TIMEOUT", phone);
          db.failedConnections++;
          saveDatabase();
          destroySession(phone, true);
        }
      }, PAIRING_TIMEOUT_MS);
    }

    res.json({ success: true, code });
  } catch (e) {
    console.error("PAIR ERROR", e.message);
    db.failedConnections++;
    saveDatabase();
    res.status(500).json({ success: false, message: "تعذر توليد الكود، حاول مرة تانية" });
  }
});

app.post("/api/reconnect", async (req, res) => {
  try {
    const phone = cleanPhone(req.body?.phone || req.body?.number);
    if (!isValidPhone(phone)) return res.status(400).json({ success: false, message: "الرقم غير صحيح" });
    if (isLinked(phone)) return res.json({ success: true, message: "متصل بالفعل" });
    if (!fs.existsSync(path.join(sessionPath(phone), "creds.json"))) {
      return res.status(404).json({ success: false, message: "ما فيش جلسة محفوظة لهذا الرقم" });
    }
    await startSession(phone, "pending");
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, message: "فشل إعادة الاتصال" });
  }
});

app.post("/api/support", (req, res) => {
  const msg = String(req.body?.msg || "").trim().slice(0, 2000);
  if (!msg) return res.status(400).json({ success: false, message: "اكتب المشكلة" });
  db.support.push({
    msg,
    contact: String(req.body?.contact || "").slice(0, 200),
    at: new Date().toISOString()
  });
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/complaint", (req, res) => {
  const title = String(req.body?.title || "").trim().slice(0, 200);
  const details = String(req.body?.details || "").trim().slice(0, 2000);
  if (!title || !details) return res.status(400).json({ success: false, message: "اكتب عنوان الشكوى وتفاصيلها" });
  db.complaints ||= [];
  const item = {
    id: crypto.randomBytes(6).toString("hex"),
    name: String(req.body?.name || "").trim().slice(0, 100),
    whatsapp: String(req.body?.whatsapp || "").trim().slice(0, 30),
    title, details, status: "new", replies: [],
    at: new Date().toISOString()
  };
  db.complaints.push(item);
  saveDatabase();
  res.json({ success: true, id: item.id });
});

app.post("/api/suggest", (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ success: false, message: "اكتب اقتراحك" });
  db.suggestions ||= [];
  db.suggestions.push({
    name: String(req.body?.name || "").trim().slice(0, 100),
    text, at: new Date().toISOString()
  });
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/ai", async (req, res) => {
  const text = String(req.body?.text || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ success: false, message: "اكتب سؤالك" });

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return res.status(503).json({ success: false, message: "الذكاء الاصطناعي غير مفعل" });

  try {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01"
      },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 700,
        system: AI_SYSTEM,
        messages: [{ role: "user", content: text }]
      })
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.error?.message || "anthropic error");
    // نجمع كل الأجزاء في فقرة واحدة عشان الرد يطلع رسالة واحدة بس
    const reply = (d.content || [])
      .filter(b => b.type === "text")
      .map(b => b.text)
      .join(" ")
      .replace(/\s*\n+\s*/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
    res.json({ success: true, reply: reply || "ما قدرت أرد، جرب تاني." });
  } catch (e) {
    console.error("AI ERROR", e.message);
    res.status(502).json({ success: false, message: "تعذر الرد الآن، حاول بعد شوية" });
  }
});

/* ----- المطور ----- */

app.post("/api/developer/login", (req, res) => {
  const hash = crypto.createHash("sha256").update(String(req.body?.password || "")).digest();
  if (!crypto.timingSafeEqual(hash, currentAdminHash())) {
    return res.status(401).json({ message: "الكود غلط" });
  }
  const token = crypto.randomBytes(32).toString("hex");
  const maxAge = 12 * 60 * 60 * 1000;
  adminTokens.set(token, Date.now() + maxAge);

  const secure = isSecure(req);
  res.cookie("rico_admin", token, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    maxAge
  });
  res.json({ success: true });
});

app.post("/api/developer/logout", (req, res) => {
  const token = getCookie(req, "rico_admin");
  if (token) adminTokens.delete(token);
  res.clearCookie("rico_admin", { httpOnly: true, sameSite: "none", secure: true });
  res.json({ success: true });
});

app.post("/api/developer/password", requireAdmin, (req, res) => {
  const cur = crypto.createHash("sha256").update(String(req.body?.current || "")).digest();
  if (!crypto.timingSafeEqual(cur, currentAdminHash())) {
    return res.status(403).json({ message: "كلمة المرور الحالية غلط" });
  }
  const next = String(req.body?.next || "");
  if (next.length < 8) return res.status(400).json({ message: "كلمة المرور الجديدة لازم تكون 8 حروف على الأقل" });
  db.adminPasswordHash = crypto.createHash("sha256").update(next).digest("hex");
  audit("تغيير كلمة المرور");
  res.json({ success: true });
});

app.get("/api/developer/complaints", requireAdmin, (req, res) => {
  res.json([...(db.complaints || [])].reverse());
});

app.post("/api/developer/complaint", requireAdmin, (req, res) => {
  const item = (db.complaints || []).find(c => c.id === req.body?.id);
  if (!item) return res.status(404).json({ message: "الشكوى مش موجودة" });
  if (["new", "review", "done"].includes(req.body?.status)) item.status = req.body.status;
  const reply = String(req.body?.reply || "").trim().slice(0, 2000);
  if (reply) item.replies.push({ text: reply, at: new Date().toISOString() });
  audit("تحديث شكوى", item.id);
  saveDatabase();
  res.json({ success: true });
});

app.get("/api/developer/suggestions", requireAdmin, (req, res) => {
  res.json([...(db.suggestions || [])].reverse());
});

app.get("/api/developer/audit", requireAdmin, (req, res) => {
  res.json([...(db.audit || [])].reverse().slice(0, 100));
});

app.get("/api/developer/stats", requireAdmin, (req, res) => {
  res.json({
    users: sessions.size,
    connected: connectedCount(),
    failed: db.failedConnections,
    limit: effectiveLimit(),
    banned: db.bannedUsers.length,
    maintenance: db.maintenance
  });
});

app.post("/api/developer/limit", requireAdmin, (req, res) => {
  const n = Number(req.body?.limit);
  if (!Number.isInteger(n) || n < 1) return res.status(400).json({ message: "الحد لازم رقم صحيح أكبر من صفر" });
  audit("تغيير الحد", `${db.installLimit} ← ${n}`);
  db.installLimit = n;
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/adjust", requireAdmin, (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isInteger(delta)) return res.status(400).json({ message: "القيمة غلط" });
  db.installAdjust += delta;
  audit("تعديل الحد", (delta > 0 ? "+" : "") + delta);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/maintenance", requireAdmin, (req, res) => {
  db.maintenance = Boolean(req.body?.on);
  audit("الصيانة", db.maintenance ? "تشغيل" : "إيقاف");
  saveDatabase();
  res.json({ success: true, maintenance: db.maintenance });
});

app.post("/api/developer/ban", requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  if (!isValidPhone(phone)) return res.status(400).json({ message: "الرقم غير صحيح" });
  if (!db.bannedUsers.includes(phone)) db.bannedUsers.push(phone);
  audit("حظر رقم", phone);
  destroySession(phone, true);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/unban", requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  db.bannedUsers = db.bannedUsers.filter(p => p !== phone);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/announce", requireAdmin, async (req, res) => {
  const text = String(req.body?.announcement || "").trim().slice(0, 2000);
  if (!text) return res.status(400).json({ message: "اكتب الإعلان" });

  let sent = 0;
  for (const [phone, entry] of sessions) {
    if (entry.status !== "linked") continue;
    try {
      await entry.sock.sendMessage(`${phone}@s.whatsapp.net`, { text });
      sent++;
    } catch (e) {
      console.error("ANNOUNCE ERROR", phone, e.message);
    }
  }

  db.announcements.push({ text, sent, at: new Date().toISOString() });
  saveDatabase();
  res.json({ success: true, sent });
});

app.get("/api/developer/commands", requireAdmin, (req, res) => {
  const span = PERIODS[req.query.period] || PERIODS.d;
  const since = Date.now() - span;
  const rows = Object.entries(db.commands)
    .map(([cmd, times]) => [cmd, times.filter(t => t >= since).length])
    .filter(r => r[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  res.json(rows);
});

app.get("/api/developer/numbers", requireAdmin, (req, res) => {
  const rows = [...sessions].map(([phone, entry]) => ({
    number: phone,
    status: entry.status === "linked" ? "متصل" : "قيد الربط",
    banned: db.bannedUsers.includes(phone)
  }));
  res.json(rows);
});

/* ================= التشغيل ================= */

const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`RICO server running on port ${PORT}`);
  restoreAllSessions().catch(e => console.error("RESTORE ALL ERROR", e.message));
});

function shutdown() {
  flushDatabase();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", e => console.error("UNHANDLED", e?.message || e));
