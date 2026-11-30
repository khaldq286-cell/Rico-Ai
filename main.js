require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { pathToFileURL } = require("url");
const pino = require("pino");
const baileys = require("@whiskeysockets/baileys");
const database = require("./database/database");

const makeWASocket = baileys.default;
const { useMultiFileAuthState, DisconnectReason, makeCacheableSignalKeyStore } = baileys;

const PORT = process.env.PORT || 3000;
// مسار الحفظ: أولاً متغير DATA_DIR لو متضاف، وإلا من ملف data-dir.txt جنب main.js
const DATA_DIR_FILE = path.join(__dirname, "data-dir.txt");
function readDataDirFile() {
  try {
    return fs.readFileSync(DATA_DIR_FILE, "utf8").trim();
  } catch {
    return "";
  }
}
// حفظ الجلسات بين التشغيلات (إعادة الربط تلقائي بعد أي restart).
// محتاج DATA_DIR على Disk دائم. لو false: الجلسات في فولدر مؤقت وما بترجع بعد restart.
const PERSIST_SESSIONS = true;
const DATA_DIR = PERSIST_SESSIONS
  ? (process.env.DATA_DIR || readDataDirFile() || __dirname)
  : __dirname;
if (PERSIST_SESSIONS && DATA_DIR === __dirname) {
  console.warn("WARNING: DATA_DIR غير مضبوط ولا في data-dir.txt. الجلسات راح تنمسح عند كل deploy.");
}
const SESSION_DIR = PERSIST_SESSIONS
  ? path.join(DATA_DIR, "sessions")
  : path.join(os.tmpdir(), "rico-sessions");
const PLUGINS_DIR = path.join(__dirname, "plugins");
const PAIRING_TIMEOUT_MS = 120000;
const MAX_RECONNECTS = 5;
const RESTORE_GAP_MS = 1500; // فاصل بين رجوع كل رقم بعد تشغيل السيرفر
const AI_MODEL = process.env.AI_MODEL || "claude-haiku-5-5";
const ADMIN_CODE = process.env.RICO_ADMIN_ACTIVATION_CODE;
const ADMIN_HASH = ADMIN_CODE ? crypto.createHash("sha256").update(ADMIN_CODE).digest() : null;
const PERIODS = { d: 864e5, w: 7 * 864e5, y: 365 * 864e5 };
const AI_SYSTEM = "أنت RICO AI، مساعد لمنصة RICO BOT. اتكلم عربي عادي زي الكلام اليومي بين الناس، بجمل قصيرة وواضحة. رد دايماً برسالة واحدة متصلة، من غير تقسيم لرسايل أو مقدمات طويلة، ومن غير قوائم إلا لو المستخدم طلبها. ساعد في تنصيب البوت وحل مشاكل الربط، ولو السؤال خارج الموضوع ساعد بقدر المستطاع.";

// قناة RICO BOT: رسائل البوت بتظهر كأنها معاد توجيهها من القناة
const CHANNEL_LINK = "https://whatsapp.com/channel/0029VbEATWdHgZWfwMtoip0V";
const CHANNEL_CODE = "0029VbEATWdHgZWfwMtoip0V";
const BUILD = "r17-sections"; // علامة النسخة: بتظهر في آخر القائمة وفي اللوغ
const CHANNEL_NAME = "RICO BOT";

// أرقام المطورين (على مستوى المنصة كلها)
const ADMIN_NUMBERS = String(process.env.RICO_ADMIN_NUMBERS || "")
  .split(",")
  .map(v => String(v).replace(/\D/g, "").replace(/^0+/, ""))
  .filter(Boolean);
// رقم المطور الأساسي: دايماً يكون عنده لوحة المطور
const DEV_OWNER = "24926041710";
if (!ADMIN_NUMBERS.includes(DEV_OWNER)) ADMIN_NUMBERS.push(DEV_OWNER);

if (!ADMIN_CODE) {
  console.error("RICO_ADMIN_ACTIVATION_CODE is missing");
  process.exit(1);
}

fs.mkdirSync(SESSION_DIR, { recursive: true });

// ملف numbers.json: قائمة الأرقام المربوطة. بعد أي تشغيل للسيرفر بنرجع كل رقم فيهو تلقائي.
// (الرجوع التلقائي محتاج كمان فولدر sessions، عشان كده DATA_DIR لازم يكون على Disk دائم)
const NUMBERS_FILE = path.join(DATA_DIR, "numbers.json");
function loadRegistry() {
  try {
    const a = JSON.parse(fs.readFileSync(NUMBERS_FILE, "utf8"));
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}
function saveRegistry(list) {
  try {
    fs.writeFileSync(NUMBERS_FILE, JSON.stringify([...new Set(list)], null, 2));
  } catch (e) {
    console.error("REGISTRY SAVE ERROR", e.message);
  }
}
function registryAdd(phone) {
  if (!PERSIST_SESSIONS) return;
  const list = loadRegistry();
  if (!list.includes(phone)) saveRegistry([...list, phone]);
}
function registryRemove(phone) {
  if (!PERSIST_SESSIONS) return;
  saveRegistry(loadRegistry().filter(p => p !== phone));
  mongoStore.removePhone(phone).catch(e => console.error("MONGO REMOVE ERROR", e.message));
}

const mongoStore = require("./store/mongo-sessions");

const logger = pino({ level: "silent" });
const db = database.load();
db.commands ||= {};
db.bannedUsers ||= [];
db.announcements ||= [];
db.support ||= [];
db.groups ||= {};
db.users ||= {};
db.welcomed ||= [];
db.channelJid ||= process.env.CHANNEL_JID || null;
db.assistants ||= []; // المطورين المساعدين: [{ id, name, hash }]
db.suggestions ||= []; // اقتراحات الواتساب: [{ from, text, t }]

// الـ plugins القديمة بتتوقع global.db و global.saveDB
global.db = db;

const sessions = new Map();    // phone -> { sock, status, reconnects, persistent, pairTimer }
const adminTokens = new Map(); // token -> expiresAt
const tokenRole = new Map();   // token -> "main" | "assistant"

/* ================= helpers ================= */

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stripDevice = j => String(j || "").replace(/:\d+@/, "@");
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
global.saveDB = saveDatabase;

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

/* ================= القناة (إعادة التوجيه) ================= */

// نجيب الـ JID بتاع القناة من رابط الدعوة مرة واحدة ونخزنه
async function resolveChannel(sock) {
  if (db.channelJid) return;
  try {
    const meta = await sock.newsletterMetadata("invite", CHANNEL_CODE);
    if (meta?.id) {
      db.channelJid = meta.id;
      saveDatabase();
      console.log("CHANNEL JID", meta.id);
    }
  } catch (e) {
    console.error("CHANNEL RESOLVE ERROR", e.message);
  }
}

// يضيف علامة "معاد توجيهها من القناة" على أي رسالة بيبعتها البوت
function withChannel(content) {
  if (!db.channelJid || !content || typeof content !== "object") return content;
  if (content.react || content.delete || content.edit || content.forward) return content;
  const sendable = ["text", "image", "video", "audio", "document", "sticker", "caption", "contacts"];
  if (!sendable.some(k => k in content)) return content;

  return {
    ...content,
    contextInfo: {
      ...(content.contextInfo || {}),
      isForwarded: true,
      forwardingScore: 1,
      forwardedNewsletterMessageInfo: {
        newsletterJid: db.channelJid,
        newsletterName: CHANNEL_NAME,
        serverMessageId: 100
      }
    }
  };
}

/* ================= الإضافات (plugins) ================= */

const CATEGORY_NAMES = {
  islam: "اسلام",
  admins: "ادمن",
  group: "القروب",
  games: "الالعاب",
  status: "الحالة",
  stickers: "ستيكرات",
  userinfo: "معلومات",
  logo: "لوجو",
  ai: "الذكاء الاصطناعي",
  other: "اخرى",
  tools: "ادوات",
  suggest: "اضافة اقتراح",
  complaint: "شكوى",
  owner: "المطور",
  features: "مميزات البوت",
  guide: "شرح البوت كامل",
  subbots: "التنصيب والبوتات",
  developer: "لوحة المطور",
  replies: "الردود",
  download: "التحميل",
  fun: "المرح"
};

// الأقسام المتفق عليها: الأمر بيدخل القسم بالاسم، بغض النظر عن فولدر الملف
const SECTION_ORDER = ["islam", "admins", "group", "games", "status", "stickers", "userinfo", "logo", "subbots", "tools", "suggest", "complaint", "owner", "features"];

// اسم الأمر اللي بيظهر تحت "الأقسام" في القائمة لكل قسم
const SECTION_CMD = {
  admins: "ادمن", games: "العاب", group: "قروب", replies: "الردود", info: "معلومات", tools: "ادوات",
  islam: "اسلام", logo: "لوجو", ai: "ai", edit: "edit"
};
const COMMAND_SECTIONS = {};
const addSection = (key, names) => names.forEach(n => (COMMAND_SECTIONS[n] = key));

addSection("admins", [
  "ايديت", "ترقية", "انزال", "ترحيب", "وداع", "كتم", "فك الكتم", "مانع",
  "قبول طلبات الانضمام", "رفض الطلبات الانضمام", "اضافة حد", "زيادة الحد",
  "قفل", "فتح", "طرد", "رابط", "منشن", "تحذيرات"
]);
addSection("games", [
  "العاب", "علم", "تفكيك", "تركيب", "سؤال", "لغز", "تخمين", "تقييم",
  "زواج", "نقاط", "متصدرين", "متجر", "شراء", "نكتة", "حكمة"
]);
addSection("other", ["ai"]);
addSection("logo", ["لوجو", "لوغو", "logo"]);
addSection("status", ["حالة"]);
addSection("userinfo", ["معلومات"]);
addSection("stickers", ["تحويل الصورة الى ستيكر", "تحويل الاستيكر الى صورة"]);
addSection("other", ["الردود", "اوامر", "menu", "قائمة", "ايديت"]);
addSection("complaint", ["شكوى"]);
addSection("suggest", ["اضافة اقتراح"]);
addSection("owner", ["المطور"]);
addSection("features", ["مميزات البوت", "شرح البوت كامل"]);
// القائمة الكاملة لكل قسم (الشغال وغير الشغال)
addSection("admins", [
  "طرد",
  "حظر",
  "فك الحظر",
  "كتم",
  "فك الكتم",
  "تحذير",
  "سحب تحذير",
  "تحذيرات",
  "تصفير التحذيرات",
  "ترقية",
  "تنزيل",
  "المشرفين",
  "معلومات العضو",
  "نشاط العضو",
  "تقييد",
  "إلغاء التقييد",
  "إزالة عضو",
  "قفل",
  "فتح",
  "قفل الروابط",
  "فتح الروابط",
  "قفل الصور",
  "فتح الصور",
  "قفل الفيديو",
  "فتح الفيديو",
  "قفل الصوت",
  "فتح الصوت",
  "قفل الملصقات",
  "فتح الملصقات",
  "قفل الملفات",
  "فتح الملفات",
  "قفل المنشن",
  "فتح المنشن",
  "قفل السبام",
  "فتح السبام",
  "قفل الكلمات",
  "فتح الكلمات",
  "قفل المكالمات",
  "فتح المكالمات",
  "ترحيب",
  "تعديل الترحيب",
  "إيقاف الترحيب",
  "تشغيل الترحيب",
  "وداع",
  "تعديل الوداع",
  "إيقاف الوداع",
  "تشغيل الوداع",
  "قوانين",
  "تعديل القوانين",
  "تثبيت",
  "إزالة التثبيت",
  "مسح",
  "مسح الكل",
  "رابط المجموعة",
  "تغيير الاسم",
  "تغيير الوصف",
  "إحصائيات المجموعة",
  "معلومات المجموعة",
  "إضافة كلمة",
  "حذف كلمة",
  "قائمة الكلمات",
  "تصفير الكلمات",
  "حماية",
  "حماية الروابط",
  "حماية السبام",
  "حماية المنشن",
  "حماية الصور",
  "حماية الفيديو",
  "حماية الملفات",
  "حماية الكلمات",
  "حماية الإضافة",
  "إعدادات الحماية",
  "إيقاف الحماية",
  "تشغيل الحماية",
  "سجل الادمن",
  "صلاحياتي",
  "إعدادات الادمن",
  "تعيين مشرف",
  "إزالة مشرف",
  "قائمة المشرفين",
  "صلاحيات المجموعة",
  "منشن",
  "منشن مخفي",
  "منشن المشرفين",
  "منشن الأعضاء",
  "منشن الكل",
  "إحصائيات الأعضاء",
  "عدد الأعضاء",
  "قائمة الأعضاء",
  "الممنوعين",
  "قائمة المحظورين",
  "قائمة المكتومين",
  "بلاغ",
  "سجل المخالفات",
  "تقرير المجموعة",
  "التحكم في المجموعة"
]);
addSection("games", [
  "تحدي",
  "صراحة",
  "جرأة",
  "حقيقة",
  "مين",
  "لو خيروك",
  "اكمل",
  "خمن",
  "لغز",
  "فوازير",
  "سؤال",
  "سرعة",
  "حروف",
  "كلمة",
  "كلمات",
  "ضد",
  "مرادف",
  "ترتيب",
  "المبعثرة",
  "اسم حيوان",
  "اسم نبات",
  "اسم جماد",
  "اسم دولة",
  "اسم مدينة",
  "ساحة",
  "المنافسة",
  "المتسابقين",
  "تصويت",
  "سؤال جماعي",
  "تحدي جماعي",
  "مين الأذكى",
  "مين الأكثر",
  "خمن العضو",
  "رتب الأعضاء",
  "رياضيات",
  "حساب",
  "ذكاء",
  "ألغاز",
  "لغز اليوم",
  "اختبر ذكاءك",
  "الذاكرة",
  "كويز",
  "اختبار",
  "معلومات عامة",
  "ثقافة",
  "عواصم",
  "نرد",
  "عملة",
  "قرعة",
  "حظ",
  "اختيار",
  "عشوائي",
  "زواج",
  "حب",
  "توافق",
  "شخصيتك",
  "مزاجك",
  "حظك اليوم",
  "كتابة",
  "سرعة الكتابة",
  "خمن الرقم",
  "خمن العلم",
  "خمن الصورة",
  "خمن الأغنية",
  "خمن الشخصية",
  "كمل الجملة",
  "كمل المثل",
  "كمل الآية"
]);
addSection("group", [
  "القروب",
  "معلومات القروب",
  "اسم القروب",
  "وصف القروب",
  "رابط القروب",
  "أعضاء القروب",
  "مشرفين القروب",
  "قوانين القروب",
  "إحصائيات القروب",
  "نشاط القروب",
  "تفاعل اليوم",
  "أكثر عضو",
  "أقل عضو",
  "ترتيب التفاعل",
  "متصدر التفاعل",
  "نقاط التفاعل",
  "تصفير التفاعل",
  "رسالة القروب",
  "صندوق الاقتراحات",
  "اقتراح",
  "تصويت",
  "إنشاء تصويت",
  "جدول القروب",
  "إعلانات القروب",
  "موضوع القروب",
  "تسجيل",
  "تسجيل خروج",
  "قائمة المسجلين",
  "حذف تسجيل",
  "تصفير التسجيل",
  "قائمة الانتظار",
  "تذكير القروب",
  "جدول المواعيد",
  "تنبيه جماعي",
  "منشن عشوائي",
  "عضو عشوائي",
  "اختيار عضو",
  "ضيف اليوم",
  "عضو الأسبوع",
  "تقييم القروب",
  "نشاط الأعضاء"
]);

addSection("stickers", [
  "ستيكر",
  "ملصق",
  "استيكر",
  "ملصق متحرك",
  "ستيكر متحرك",
  "صورة لستيكر",
  "فيديو لستيكر",
  "جيف لستيكر",
  "كتابة لستيكر",
  "نص لستيكر",
  "ايموجي لستيكر",
  "قص",
  "تغيير الحجم",
  "إزالة الخلفية",
  "خلفية شفافة",
  "إضافة نص",
  "إضافة ايموجي",
  "إطار",
  "دمج",
  "قلب",
  "تدوير",
  "حفظ ستيكر",
  "حذف ستيكر",
  "ستيكراتي",
  "حزمة ستيكر",
  "اسم الحزمة",
  "معلومات ستيكر",
  "ميم لستيكر",
  "لوجو لستيكر",
  "رمز لستيكر",
  "ملصق عشوائي",
  "ستيكر اليوم"
]);

const MENU_LINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

// نص القائمة الرئيسية (نفسو بيتبعت كترحيب بعد الربط)
function menuHeader(sections) {
  const icons = ["🔷", "🧧", "⚜", "🔶", "🪻", "🌙", "👑", "🛡️", "📌"];
  const rows = sections.map((s, i) => {
    const last = i === sections.length - 1;
    return `> ${last ? "└" : "├"}─ ${i + 1} ${icons[i % icons.length]} *${s.title}*`;
  });
  const cmds = sections.map(s => SECTION_CMD[s.key]).filter(Boolean).map(c => "." + c);
  return (
    `━━ ╼╃ ⌬〔 ⦿⃟RICO BOT 〕⌬ ╾✦ ━━\n` +
    `   ✦ *اخـــــتار قـــسم* ✦\n` +
    `╾❖ ━━\n` +
    rows.join("\n") + `\n` +
    `╾❖ ━━\n` +
    `─── ‹ 📜 *☾ الأقسام ☽* › ───\n` +
    cmds.map(c => `> ➤ ${c}`).join("\n") + `\n` +
    `╾❖ ━━\n` +
    `  『 ⦿⃟𝑹𝑰𝑪𝑶 𝑩𝑶𝑻 』`
  );
}
// واجهة .اوامر: الحالة والسرعة والتاريخ والساعة (توقيت السودان) + الأقسام مرقمة
function menuPanel(sections, info = {}) {
  const now = new Date();
  const fmtDate = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Khartoum", day: "2-digit", month: "2-digit", year: "numeric" }).format(now);
  const fmtTime = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Khartoum", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  const rows = sections.map((s, i) => `> ${i + 1}. ${s.title}`).join("\n");
  return (
    `*RICO BOT*\n` +
    `الحـالة: ${db.maintenance ? "🛠 صيانة" : "✅ شغال"}\n` +
    `> سـرعة الاسـتجابة ✨: ${info.ms ?? "—"} ms\n` +
    `> التـاريخ 📝: ${fmtDate}\n` +
    `> السـاعة ⌚: ${fmtTime}\n` +
    `> المطور: 𝑹𝑰𝑪𝑶\n` +
    `> المستخدم: ${info.user ? "@" + info.user : "—"}\n\n` +
    `👑اڪتـب اسم القسم اللي تبيه تحت 👇\n\n` +
    `الاقسـام 📂\n` +
    `${rows}\n\n` +
    `> ⦂ RICO BOT ╷\n` +
    `اڪـتب اسـم القـسم الـذي تـريده ومـعه (.) ڪ بادئة`
  );
}


// رسالة الترحيب بالشكل الجديد: إطار البوت + بيانات المستخدم + السجل + القائمة
const withTimeout = (p, ms) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);

// يجيب رابط صورة البروفايل لأول رقم ينجح، أو null لو مخفية
async function getProfilePic(sock, jids) {
  for (const j of jids.filter(Boolean)) {
    try {
      const url = await withTimeout(sock.profilePictureUrl(j, "image"), 4000);
      if (url) return url;
    } catch {}
  }
  return null;
}

const toLatinDigits = v => String(v).replace(/[٠-٩]/g, d => "٠١٢٣٤٥٦٧٨٩".indexOf(d));

class PairError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// يولد كود الاقتران لرقم (بيستخدمه أمر .تنصيب)
// أماكن طلبات التنصيب: الرقم -> { jid, sock } عشان نبعت الترحيب لنفس المكان بعد الربط
const pairOrigins = new Map();

async function pairNumber(phone, origin = null) {
  if (!isValidPhone(phone)) throw new PairError(400, "الرقم غير صحيح");
  if (db.maintenance) throw new PairError(503, "السيرفر في وضع الصيانة حالياً");
  if (db.bannedUsers.includes(phone)) throw new PairError(403, "الرقم محظور");
  if (isLinked(phone)) throw new PairError(409, "الرقم مرتبط بالفعل");
  if (!sessions.has(phone) && sessions.size >= effectiveLimit()) {
    throw new PairError(429, "وصلنا للحد الأقصى من التنصيبات");
  }
  db.welcomed = db.welcomed.filter(p => p !== phone);
  saveDatabase();

  await startSession(phone, "pending");
  await sleep(2500);

  const sock = sessions.get(phone)?.sock;
  if (!sock) throw new Error("session lost");

  const code = await sock.requestPairingCode(phone);
  console.log("PAIR CODE GENERATED", phone, code);
  if (origin) pairOrigins.set(phone, origin);

  const current = sessions.get(phone);
  if (current?.sock === sock) {
    current.pairTimer = setTimeout(() => {
      if (sessions.get(phone)?.status !== "linked") {
        console.log("PAIR TIMEOUT", phone);
        pairOrigins.delete(phone);
        db.failedConnections++;
        saveDatabase();
        destroySession(phone, true);
      }
    }, PAIRING_TIMEOUT_MS);
  }
  return code;
}

function buildWelcomeText(sock, phone, pingMs) {
  const name = String(sock.user?.name || "").trim() || phone;
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Khartoum", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const get = t => fmt.find(x => x.type === t)?.value || "00";
  const date = `${get("year")}-${get("month")}-${get("day")}`;
  const time = `${get("hour")}:${get("minute")}:${get("second")}`;
  const uptime = new Date(process.uptime() * 1000).toISOString().slice(11, 19);
  const sections = menuSections(true, false);
  const cmdCount = sections.reduce((n, s) => n + s.cmds.length, 0);

  return (
    `━━ ╼╃ ⌬〔 ⦿⃟RICO BOT 〕⌬ ╾✦ ━━\n` +
    `> ├─ 🧧 الاسم : ${name}\n` +
    `> ├─ ⚜ المطور : 𝑹𝑰𝑪𝑶\n` +
    `> ├─ 🔷 التاريخ : ${date}\n` +
    `> └─ ⌛ الوقت : ${time}\n` +
    `╾❖ ━━\n` +
    `─── ‹ 📜 *☾ السجِل ☽* › ───\n` +
    `> ⏳ التشغيل : ${uptime}\n` +
    `> 👁️‍🗨️ الأوامر : ${cmdCount}\n` +
    `> 📂 الأقسام : ${sections.length}\n` +
    `> ⚡ الاستجابة : ${pingMs}ms\n` +
    `╾❖ ━━\n` +
    `*لـــــــا تحــــاول فـــــهم RICO BOT*\n` +
    ` 『 ⦿⃟𝑹𝑰𝑪𝑶 𝑩𝑶𝑻 』`
  );
}

const menuState = require(path.join(__dirname, "plugins", "menu", "state"));

// رقم الرسالة اللي المستخدم عمل عليها ريبلاي (لو فيه)
function quotedId(m) {
  const mm = m?.message || {};
  for (const k of Object.keys(mm)) {
    const id = mm[k]?.contextInfo?.stanzaId;
    if (id) return id;
  }
  return null;
}



// لو الرسالة رد على زر أو قائمة: نرجّع الـ id كنص (مثلاً ".اوامر 3")
function tappedText(msg) {
  const inter = msg?.message?.interactiveResponseMessage;
  const params = inter?.nativeFlowResponseMessage?.paramsJson;
  if (params) {
    try { return JSON.parse(params).id || ""; } catch { return ""; }
  }
  return msg?.message?.buttonsResponseMessage?.selectedButtonId || "";
}

// الأقسام اللي بعد الأقسام الرئيسية بالترتيب (بدل قسم "اخرى" القديم)
const MENU_TAIL = [
  { key: "edit", title: "ايديت", name: "ايديت" },
  { key: "channel", title: "قناة المطور", name: "قناة المطور" },
  { key: "ai", title: "الذكاء الاصطناعي", name: "ai" },
  { key: "replies", title: "ردود البوت", name: "الردود" }
];

// قائمة .اوامر المرقمة: الأقسام الرئيسية، بعدها الأربعة، وبعدها لوحة المطور للمطور بس
function menuSections(isAdmin, isDev) {
  const all = buildSections(isAdmin, isDev);
  const main = all.filter(s => s.key !== "other" && s.key !== "developer");
  const allCmds = all.flatMap(s => s.cmds);
  const tail = [];
  for (const t of MENU_TAIL) {
    const cmd = allCmds.find(c => c.name === t.name);
    if (cmd) tail.push({ key: t.key, title: t.title, cmds: [cmd] });
  }
  // لوحة المطور قسم أساسي للمطور بس (الأمر نفسو بيفتح اللوحة)
  const devSec = isDev ? [{ key: "developer", title: "لوحة المطور", cmds: [{ name: "لوحة المطور", admin: false }] }] : [];
  return [...main, ...devSec, ...tail];
}

// شكل القسم: صندوق بالعنوان، وكل أمر تحته بالنقطة (بدون أرقام)
function renderSection(sec) {
  const n = sec.cmds.length;
  const rows = sec.cmds.map((c, i) => `> ${i === n - 1 ? "└" : "├"}─ .${c.name}${c.admin ? " 🔒" : ""}`).join("\n");
  const note = sec.key === "stickers"
    ? "\n\nاعمل ريبلاي للصورة او الاستيكر واكتب (.تحويل) والبوت هيفهمك"
    : "";
  return `━━ ╼╃ ⌬〔 قــسم ${sec.title} 〕⌬ ╾✦ ━━\n${rows}\n╾❖ ━━${note}`;
}

const menuPlugin = {
  name: "menu",
  category: "other",
  commands: ["اوامر", "menu", "قائمة"],
  run: async ctx => {
    const sections = menuSections(ctx.isAdmin, ctx.isDev);
    if (!sections.length) return ctx.reply("ما في أوامر محملة حالياً.");

    const arg = ctx.args[0];
    const key = `${ctx.jid}|${ctx.sender}`;
    const line = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

    if (!arg) {
      // القائمة بصورة رقم البوت (صاحب الرقم المنصّب) + منشن للمستخدم اللي طلبها
      const userJid = `${ctx.sender}@s.whatsapp.net`;
      const t0 = Date.now();
      const pic = await getProfilePic(ctx.sock, [stripDevice(ctx.sock.user?.id)]);
      const ms = Date.now() - t0;
      const caption = `${menuPanel(sections, { ms, user: ctx.sender })}`;
      let res;
      try {
        res = pic
          ? await ctx.sock.sendMessage(ctx.jid, { image: { url: pic }, caption, mentions: [userJid] }, { quoted: ctx.msg })
          : await ctx.sock.sendMessage(ctx.jid, { text: caption, mentions: [userJid] }, { quoted: ctx.msg });
      } catch (e) {
        console.error("MENU PIC ERROR", e.message);
        res = await ctx.reply(caption);
      }
      menuState.set(key, { kind: "main", count: sections.length, msgId: res?.key?.id });
      return res;
    }

    const num = Number(arg);
    const sec = (Number.isInteger(num) && sections[num - 1]) || sections.find(s => s.key === arg || s.title === arg);
    if (!sec) return ctx.reply("القسم ده مش موجود، اكتب .اوامر عشان تشوف الأقسام.");

    const res = await ctx.reply(renderSection(sec));
    // داخل القسم: الأرقام ما بتشغّل شي، والأوامر بالنقطة والاسم بس
    menuState.clear(key);
    return res;
  }
};

// قناة المطور: رابط قناة البوت
const channelPlugin = {
  name: "channel",
  category: "other",
  commands: ["قناة المطور"],
  run: async ctx => ctx.reply(`📢 قناة المطور:\nhttps://whatsapp.com/channel/${CHANNEL_CODE}`)
};

// إضافات مدمجة:// إضافات مدمجة: القائمة وأوامر المطور
// dev: true  = للمطورين بس (RICO_ADMIN_NUMBERS)، لأنها بتأثر على المنصة كلها
const SECTION_ALIASES = {
  "ادمن": "admins", "الادمن": "admins", "admin": "admins",
  "اسلام": "islam", "الاسلام": "islam",
  "العاب": "games", "الالعاب": "games",
  "لوجو": "logo", "لوغو": "logo", "logo": "logo",
  "ai": "ai", "ذكاء": "ai", "ايديت": "edit", "المطور": "owner",
  "مرح": "games", "ادوات": "tools", "الادوات": "tools"
};

const sectionFallback = {
  name: "section-fallback",
  fallback: true,
  run: async ctx => {
    const raw = ctx.text.trim();
    if (!/^[.!\/#]/.test(raw)) return false;
    const body = raw.replace(/^[.!\/#]/, "").trim();
    const key = SECTION_ALIASES[body.toLowerCase()];
    const sec = menuSections(ctx.isAdmin, ctx.isDev).find(s => s.title === body || s.key === body || (key && s.key === key));
    if (!sec) return false;
    await ctx.reply(renderSection(sec));
    return true;
  }
};

// واجهة البوتات الفرعية: ملفات plugins/subbots/ بتستخدمها (التنصيب والإدارة والمتابعة)
global.ricoSubBots = {
  PairError,
  pairNumber,
  limit: () => effectiveLimit(),
  list: () => [...sessions.entries()].map(([phone, s]) => ({
    phone,
    id: s.sock?.user?.id || phone,
    name: s.sock?.user?.name || "",
    connected: s.status === "linked",
    status: s.status,
    messages: s.messages || 0
  })),
  socket: phone => {
    const s = sessions.get(phone);
    return s && s.status === "linked" ? s.sock : null;
  },
  remove: phone => {
    if (!sessions.has(phone) && !fs.existsSync(sessionPath(phone))) return false;
    destroySession(phone, true);
    return true;
  }
};

// واجهة لوحة المطور: plugins/developer/ بتستخدمها
global.ricoDev = {
  db,
  save: saveDatabase,
  connectedCount,
  effectiveLimit,
  uptime: () => fmtUptime(Date.now() - BOT_STARTED),
  announce: async text => {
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
    return sent;
  }
};

global.ricoMenu = { build: buildSections };

/* ---------- الأقسام الجديدة: الحالة والمعلومات، المرح، الأدوات ---------- */

const BOT_STARTED = Date.now();
const fmtUptime = ms => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)} س ${Math.floor((s % 3600) / 60)} د ${s % 60} ث`;
};
const firstWordOf = text => String(text || "").trim().split(/\s+/)[0].replace(/^[.!\/#]/, "").toLowerCase();

const infoPlugin = {
  name: "info",
  category: "info",
  commands: ["حالة", "معلومات"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    if (first === "حالة") {
      return ctx.reply(
        `━━ ╼╃ ⌬〔 حالة البوت 〕⌬ ╾✦ ━━\n` +
        `> ├─ 💚 الاستقرار : ${db.maintenance || db.paused ? "⚠️ غير مستقر" : "مستقر ✅"}\n` +
        `> ├─ ⏳ التشغيل : ${fmtUptime(Date.now() - BOT_STARTED)}\n` +
        `> ├─ 👑 المطور : 𝑹𝑰𝑪𝑶\n` +
        `> ${ctx.isDev || ctx.isAdmin ? "├" : "└"}─ 🛠 الصيانة : ${db.maintenance ? "⛔ مفعّلة" : "✅ متوقفة"}\n` +
        (ctx.isDev || ctx.isAdmin ? `> └─ 🧮 الحد الاقصى للبوتات : ${effectiveLimit()}\n` : "") +
        `╾❖ ━━`
      );
    }
    // معلومات المستخدم: الرقم والاسم والحول (البايو)
    const who = ctx.sender;
    const name = ctx.msg?.pushName || "—";
    let about = "ما في حول";
    try {
      const st = await ctx.sock.fetchStatus(`${who}@s.whatsapp.net`);
      const found = Array.isArray(st) ? st[0]?.status : st?.status;
      if (found) about = found;
    } catch {}
    return ctx.reply(
      `━━ ╼╃ ⌬〔 معلومات 〕⌬ ╾✦ ━━\n` +
      `> ├─ 📱 الرقم : ${who}\n` +
      `> ├─ 👤 الاسم : ${name}\n` +
      `> └─ 📝 الحول : ${about}\n` +
      `╾❖ ━━`
    );
  }
};

const JOKES = [
  "ليه الكمبيوتر ما بيقدر ينام؟ لأنو دايماً عندو شغل مفتوح 💻",
  "واحد سأل صاحبو: إنت ليه دايماً متأخر؟ قال: الساعة دايماً ماشة قدامي ⏰",
  "قالوا للسمكة: إنتي ليه ساكتة؟ قالت: أنا في الميّة وما عندي كلام 🐟"
];
const QUOTES = [
  "الصبر مفتاح الفرج.",
  "اللي بدور يلقى، والجد ما بضيع.",
  "خليك طيب، والدنيا بتمشي معاك.",
  "القراية نور، والكلام الحلو صدقة."
];
const pickRandom = arr => arr[Math.floor(Math.random() * arr.length)];

const funPlugin = {
  name: "fun",
  category: "games",
  commands: ["نكتة", "حكمة"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    const text = first === "نكتة" ? pickRandom(JOKES) : pickRandom(QUOTES);
    return ctx.reply(`*⪩ ${first === "نكتة" ? "نكتة" : "حكمة"} ↯ •*\n\n${text}\n\n> ⦂ RICO BOT ╷`);
  }
};

const toolsPlugin = {
  name: "tools",
  category: "tools",
  commands: ["وقت", "حاسبة"],
  run: async ctx => {
    const first = firstWordOf(ctx.text);
    if (first === "وقت") {
      const now = new Intl.DateTimeFormat("ar-SD", {
        timeZone: "Africa/Khartoum", dateStyle: "full", timeStyle: "medium"
      }).format(new Date());
      return ctx.reply(`⏰ الوقت الآن في الخرطوم:\n${now}`);
    }
    // الحاسبة: أرقام وعمليات بسيطة بس، عشان ما ندخل أي كود غريب
    const expr = String(ctx.text).trim().replace(/^\S+\s*/, "").replace(/\s+/g, "").slice(0, 60);
    if (!expr) return ctx.reply("اكتب العملية بعد الأمر، مثال:\n.حاسبة 12*(3+4)");
    if (!/^[0-9+\-*/().%]+$/.test(expr)) return ctx.reply("الحاسبة بتقبل أرقام وعمليات (+ - * / % و الأقواس) بس.");
    try {
      const result = Function(`"use strict"; return (${expr});`)();
      if (typeof result !== "number" || !isFinite(result)) throw new Error("bad");
      return ctx.reply(`🧮 ${expr} = *${result}*`);
    } catch {
      return ctx.reply("العملية دي ما مفهومة، تأكد من الأقواس والأرقام.");
    }
  }
};

/* ================= قسم القروب + إشعارات + لوحة المطور + الشكاوي ================= */

if (!Array.isArray(db.devs)) db.devs = [];
if (!Array.isArray(db.complaints)) db.complaints = [];
db.paused = !!db.paused;

const isDevNumber = n => ADMIN_NUMBERS.includes(n) || db.devs.includes(n);
const myNum = sock => cleanPhone(sock.user?.id?.split(":")[0]?.split("@")[0]);
const toJid = n => `${cleanPhone(n)}@s.whatsapp.net`;
const dnorm = s => String(s || "").trim().replace(/^[.!\/#]/, "").replace(/\s+/g, " ")
  .replace(/[أإآ]/g, "ا").replace(/ة/g, "ه").replace(/ى/g, "ي");
const GLINE = "── ⋅ ⋅ ── 🪻 ── ⋅ ⋅ ──";

// وقت آخر إجراء عملناه بنفسنا على القروب، عشان ما نعلن عنو مرتين
const ownGroupAction = new Map();
const markOwn = jid => ownGroupAction.set(jid, Date.now());
const recentlyOwn = jid => Date.now() - (ownGroupAction.get(jid) || 0) < 10000;

async function groupMetaOf(sock, jid) {
  try { return await sock.groupMetadata(jid); } catch { return null; }
}
async function botIsGroupAdmin(sock, jid) {
  const meta = await groupMetaOf(sock, jid);
  const p = meta?.participants?.find(x => cleanPhone(x.id) === myNum(sock));
  return !!p && (p.admin === "admin" || p.admin === "superadmin");
}

// إشعار قصير بالزخرفة، بيمنشن اللي عمل التغيير لو عرفناه
function sendGroupNote(sock, jid, title, author) {
  const line = author ? `${title} من قــبل @${cleanPhone(author)}` : title;
  return sock.sendMessage(jid, {
    text: `*⪩ ${line} ↯ •*\n${GLINE}\n> ⦂ RICO BOT ╷`,
    mentions: author ? [toJid(author)] : []
  }).catch(e => console.error("GROUP NOTE ERROR", e.message));
}

// إشعارات تغيير الصورة (من رسالة stub في القروب)
const STUB = baileys.WAMessageStubType || {};
function handleGroupStub(sock, m) {
  const jid = m.key?.remoteJid || "";
  if (!jid.endsWith("@g.us")) return false;
  if (STUB.GROUP_CHANGE_ICON === undefined || m.messageStubType !== STUB.GROUP_CHANGE_ICON) return false;
  const author = m.key.participant || "";
  if (recentlyOwn(jid) || (author && cleanPhone(author) === myNum(sock))) return true;
  sendGroupNote(sock, jid, "تـم تغــــيير البـروفـايل", author);
  return true;
}

// إشعارات تغيير الاسم والوصف وقفل/فتح الشات (من groups.update)
function handleGroupUpdate(sock, updates) {
  for (const u of updates || []) {
    const jid = u.id;
    if (!jid || !jid.endsWith("@g.us") || recentlyOwn(jid)) continue;
    const author = u.author || u.participant || "";
    if (author && cleanPhone(author) === myNum(sock)) continue;
    if (typeof u.subject === "string") sendGroupNote(sock, jid, "تـم تغــــيير اسـم القـروب", author);
    if (typeof u.desc === "string") sendGroupNote(sock, jid, "تـم تغــــيير وصف القـروب", author);
    if (typeof u.announce === "boolean") {
      sendGroupNote(sock, jid, u.announce ? "تـم قـفل الشـات" : "تـم فـتح الشـات", author);
    }
  }
}

const groupPlugin = {
  name: "group",
  category: "group",
  commands: ["قروب", "تعديل", "تغيير", "اكثر"],
  run: async ctx => {
    if (!ctx.isGroup) return ctx.reply("أوامر القروب بتشتغل داخل القروب بس 👥");
    const parts = String(ctx.text).trim().split(/\s+/);
    const cmd = dnorm(parts[0]);
    const sub = dnorm(parts[1] || "");
    const value = parts.slice(2).join(" ").trim();

    const meta = await groupMetaOf(ctx.sock, ctx.jid);
    if (!meta) return ctx.reply("ما قدرت أجيب بيانات القروب الآن، جرب بعد شوية 🙏");

    if (cmd === "اكثر") {
      const g = db.activity?.[ctx.jid] || {};
      const top = Object.entries(g).sort((a, b) => b[1] - a[1]).slice(0, 10);
      if (!top.length) return ctx.reply("ما في تفاعل مسجل لسه 📊");
      return ctx.sock.sendMessage(ctx.jid, {
        text: `*⪩ أكثر الأعضاء تفاعل ↯ •*\n${GLINE}\n\n` +
          top.map(([n, c], i) => `⦑ ${i + 1} ⦒ @${n} — ${c} رسالة`).join("\n") +
          `\n\n${GLINE}\n> ⦂ RICO BOT ╷`,
        mentions: top.map(([n]) => toJid(n))
      }, { quoted: ctx.msg });
    }

    if (cmd === "قروب") {
      const owner = meta.owner || meta.participants?.find(p => p.admin === "superadmin")?.id || "";
      const desc = meta.desc ? String(meta.desc).trim() : "ما في وصف";
      return ctx.sock.sendMessage(ctx.jid, {
        text:
          `*⪩ معلومات القـروب ↯ •*\n${GLINE}\n\n` +
          `📛 الاسم : ${meta.subject || "-"}\n\n` +
          `📝 الوصف :\n${desc}\n\n` +
          `👑 المالك : ${owner ? "@" + cleanPhone(owner) : "غير معروف"}\n\n` +
          `${GLINE}\n> ⦂ RICO BOT ╷`,
        mentions: owner ? [toJid(owner)] : []
      }, { quoted: ctx.msg });
    }

    // باقي الأوامر: للأدمن بس، والبوت لازم يكون أدمن
    const groupAdmin = await isGroupAdmin(ctx.sock, ctx.jid, ctx.sender);
    if (!groupAdmin && !ctx.isDev) return ctx.reply("الأمر ده للأدمن بس 🔒");
    if (!(await botIsGroupAdmin(ctx.sock, ctx.jid))) return ctx.reply("لازم أكون أدمن في القروب عشان أغير حاجة 🛡️");

    if (cmd === "تعديل" && sub === "الوصف") {
      if (!value) return ctx.reply("اكتب الوصف الجديد بعد الأمر:\n.تعديل الوصف ...");
      await ctx.sock.groupUpdateDescription(ctx.jid, value.slice(0, 500));
      markOwn(ctx.jid);
      return ctx.reply("✅ تم تعديل وصف القروب");
    }
    if (cmd === "تعديل" && sub === "الاسم") {
      if (!value) return ctx.reply("اكتب الاسم الجديد بعد الأمر:\n.تعديل الاسم ...");
      await ctx.sock.groupUpdateSubject(ctx.jid, value.slice(0, 100));
      markOwn(ctx.jid);
      return ctx.reply("✅ تم تعديل اسم القروب");
    }
    if ((cmd === "تغيير" || cmd === "تعديل") && (sub === "الصورة" || sub === "البروفايل")) {
      const ci = ctx.msg.message?.extendedTextMessage?.contextInfo || {};
      const quoted = ci.quotedMessage;
      if (!quoted?.imageMessage) return ctx.reply("رد على صورة واكتب .تغيير الصورة");
      try {
        const buffer = await baileys.downloadMediaMessage(
          { key: { remoteJid: ctx.jid, id: ci.stanzaId, participant: ci.participant }, message: quoted },
          "buffer",
          {}
        );
        await ctx.sock.updateProfilePicture(ctx.jid, buffer);
        markOwn(ctx.jid);
        return ctx.reply("✅ تم تغيير صورة القروب");
      } catch (e) {
        console.error("GROUP PIC ERROR", e.message);
        return ctx.reply("ما قدرت أغير الصورة، جرب صورة تانية 🙏");
      }
    }
    return ctx.reply("الأوامر:\n.قروب\n.تعديل الوصف <الوصف>\n.تعديل الاسم <الاسم>\n.تغيير الصورة (رد على صورة)");
  }
};

// عدّاد تفاعل الأعضاء: db.activity[jid][رقم] = عدد الرسايل
function recordActivity(jid, sender) {
  db.activity ||= {};
  const g = (db.activity[jid] ||= {});
  g[sender] = (g[sender] || 0) + 1;
}

// .معلومات داخل القروب: بيعرض الاسم والصورة والوصف والمالك
const groupInfoPlugin = {
  name: "group-info",
  category: "group",
  match: (text, ctx) => !!ctx.isGroup && firstWordOf(text) === "معلومات",
  run: async ctx => {
    const meta = await groupMetaOf(ctx.sock, ctx.jid);
    if (!meta) return ctx.reply("ما قدرت أجيب بيانات القروب الآن 🙏");
    const owner = meta.owner || meta.participants?.find(p => p.admin === "superadmin")?.id || "";
    const desc = meta.desc ? String(meta.desc).trim() : "ما في وصف";
    const caption =
      `*⪩ معلومات القـروب ↯ •*\n${GLINE}\n\n` +
      `📛 الاسم : ${meta.subject || "-"}\n\n` +
      `📝 الوصف :\n${desc}\n\n` +
      `👑 المالك : ${owner ? "@" + cleanPhone(owner) : "غير معروف"}\n\n` +
      `${GLINE}\n> ⦂ RICO BOT ╷`;
    const mentions = owner ? [toJid(owner)] : [];
    const pic = await getProfilePic(ctx.sock, [ctx.jid]);
    if (pic) {
      try {
        return await ctx.sock.sendMessage(ctx.jid, { image: { url: pic }, caption, mentions }, { quoted: ctx.msg });
      } catch (e) {
        console.error("GROUP INFO PIC ERROR", e.message);
      }
    }
    return ctx.sock.sendMessage(ctx.jid, { text: caption, mentions }, { quoted: ctx.msg });
  }
};

const complaintPlugin = {
  name: "complaint",
  category: "other",
  commands: ["شكوى"],
  run: async ctx => {
    const text = String(ctx.text).trim().replace(/^\S+\s*/, "").slice(0, 500);
    if (!text) return ctx.reply("اكتب الشكوى بعد الأمر، مثال:\n.شكوى البوت بطيء");
    db.complaints.push({ from: ctx.sender, text, t: Date.now() });
    if (db.complaints.length > 500) db.complaints.splice(0, db.complaints.length - 500);
    saveDatabase();
    return ctx.reply("✅ وصلت شكواك للمطور، شكراً.");
  }
};

// أمر الاقتراح: بيوصل للمطورين في لوحة المطور
const suggestPlugin = {
  name: "suggest",
  category: "suggest",
  commands: ["اضافة اقتراح"],
  run: async ctx => {
    const text = String(ctx.text).trim().replace(/^\S+\s*/, "").slice(0, 500);
    if (!text) return ctx.reply("اكتب الاقتراح بعد الأمر، مثال:\n.اضافة اقتراح خليو يكون فيه ألعاب أكتر");
    db.suggestions.push({ from: ctx.sender, text, t: Date.now() });
    if (db.suggestions.length > 500) db.suggestions.splice(0, db.suggestions.length - 500);
    saveDatabase();
    return ctx.reply("✅ وصل اقتراحك للمطور، شكراً.");
  }
};

// قسم الإسلام: بيستخدم plugins/Islam.js (الأذكار والأحاديث والسور)
// الأوامر لازم تكون هنا عشان تظهر في الأقسام وفي .اوامر
const islamPlugin = {
  name: "islam",
  category: "islam",
  commands: ["اسلام", "اذكار", "اسماء", "حديث", "السور", "سورة", "اية"],
  run: async ctx => {
    const islam = require(path.join(__dirname, "plugins", "Islam.js"));
    const handled = await islam.handle(ctx.sock, ctx.msg, { text: ctx.text, from: ctx.jid, prefix: "." });
    if (!handled) await ctx.reply("اكتب .اسلام عشان تشوف أوامر القسم.");
  }
};

// قسم الردود: ملف plugins/welcome.js (الردود التلقائية على الكلام العادي)
// الأمر ده بس بيعرض الكلمات اللي البوت بيرد عليها، والتعديل بيتم في الملف نفسو
const repliesPlugin = {
  name: "replies",
  category: "replies",
  commands: ["الردود"],
  run: async ctx => {
    let mod;
    try {
      mod = require(path.join(__dirname, "plugins", "welcome.js"));
    } catch (e) {
      console.error("REPLIES LOAD ERROR", e.message);
      return ctx.reply("ملف الردود ما قدرت أقراه الآن.");
    }
    const triggers = mod.replies.map(([keys]) => keys[0]);
    const shown = triggers.slice(0, 40).map((t, i) => `> ${i + 1}. ${t}`).join("\n");
    const more = triggers.length > 40 ? `\n> ... و${triggers.length - 40} كلمات تانية` : "";
    return ctx.reply(
      `━━ ╼╃ ⌬〔 الردود التلقائية 〕⌬ ╾✦ ━━\n` +
      `> ├─ 📌 الحالة : ${mod.CONFIG.enabled ? "✅ شغالة" : "⛔ متوقفة"}\n` +
      `> ├─ 👥 القروبات : ${mod.CONFIG.inGroups ? "✅ بترد" : "⛔ لا"}\n` +
      `> └─ 🧩 مجموعات الكلام : ${mod.replies.length}\n` +
      `╾❖ ━━\n${shown}${more}\n╾❖ ━━`
    );
  }
};

// أمر مش موجود: بيرد "جاري البحث"، وبعد شوية الرسالة تتعدل تقول ما في أمر بالاسم دا
async function unknownCommand(sock, jid, m, typed) {
  try {
    const first = await sock.sendMessage(jid, { text: "جـاري البحـث عـن هـذا الامر" }, { quoted: m });
    await sleep(4000);
    await sock.sendMessage(jid, {
      text: `لا يوجد امر اسمه ${typed} جـرب ڪـتابة .اوامر`,
      edit: first.key
    });
  } catch (e) {
    console.error("UNKNOWN CMD ERROR", e.message);
  }
}

const builtinPlugins = [
  sectionFallback,
  {
    name: "greeting",
    match: (text, ctx) => !ctx.isGroup && (!ctx.msg.key.fromMe || ctx.isSelfChat) && /^(ال)?سلام/.test(text),
    run: async ctx => {
      await ctx.reply("وعليكم السلام ورحمة الله 👋");
    }
  },
  menuPlugin,
  channelPlugin,
  groupPlugin,
  groupInfoPlugin,
  complaintPlugin,
  suggestPlugin,
  infoPlugin,
  funPlugin,
  repliesPlugin,
  toolsPlugin,
  islamPlugin,
  {
    name: "admin-stats",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["stats"],
    run: async ctx => {
      await ctx.reply(`الأرقام المتصلة: ${connectedCount()}\nالحد الأقصى: ${effectiveLimit()}`);
    }
  },
  {
    name: "admin-maintenance",
    admin: true,
    dev: true,
    category: "owner",
    commands: ["maintenance"],
    run: async ctx => {
      db.maintenance = !db.maintenance;
      saveDatabase();
      await ctx.reply(db.maintenance ? "تم تفعيل وضع الصيانة" : "تم إيقاف وضع الصيانة");
    }
  }
];

const plugins = [];

// يمشي على كل الفولدرات الفرعية جوه plugins
function walk(dir) {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out = out.concat(walk(full));
    else if (e.name.endsWith(".js")) out.push(full);
  }
  return out;
}

// القسم من اسم الفولدر: plugins/games/xo.js => games (لو الملف ما حدد category)
function folderCategory(full) {
  const parts = path.relative(PLUGINS_DIR, full).split(path.sep);
  return parts.length > 1 ? parts[0].toLowerCase() : "other";
}

// يدعم شكلين:
// 1) الفريمورك القديم: export default handler مع handler.command
// 2) الشكل الجديد: { name, commands?, match?, run }  أو مصفوفة منهم
//    وإضافة { auto: true, run } = رد تلقائي بيشتغل لو ما في أمر مطابق
async function loadPlugins() {
  plugins.length = 0;
  plugins.push(...builtinPlugins);

  if (!fs.existsSync(PLUGINS_DIR)) {
    console.log("PLUGINS DIR NOT FOUND:", PLUGINS_DIR);
    return;
  }

  for (const full of walk(PLUGINS_DIR)) {
    try {
      // ?t= بيخلي إعادة التحميل تجيب النسخة الجديدة من الملف
      const mod = await import(pathToFileURL(full).href + `?t=${Date.now()}`);
      const exp = mod.default ?? mod;
      if (typeof mod.handle === "function" && !mod.commands) {
        plugins.push({
          file: full,
          name: path.basename(full),
          auto: true,
          category: "other",
          run: async ctx => !!(await mod.handle(ctx.sock, ctx.msg, { text: ctx.text, from: ctx.jid, prefix: ".", isGroup: ctx.isGroup }))
        });
        continue;
      }
      const list = Array.isArray(exp) ? exp : [exp];

      for (const p of list) {
        if (typeof p === "function") {
          plugins.push({
            file: full,
            legacy: true,
            handler: p,
            command: [].concat(p.command || []).map(c => String(c).toLowerCase()),
            usage: [].concat(p.usage || p.command || []).map(String),
            category: p.category || folderCategory(full),
            admin: p.admin,
            group: p.group
          });
        } else if (p && typeof p.run === "function") {
          plugins.push({ file: full, ...p, category: p.category || folderCategory(full) });
        }
      }
    } catch (e) {
      console.error("PLUGIN LOAD ERROR", path.basename(full), e.message);
    }
  }

  const names = plugins.filter(p => p.legacy).flatMap(p => p.command);
  const modern = plugins.filter(p => !p.legacy && p.file).flatMap(p => p.commands || []);
  console.log("PLUGINS LOADED", plugins.length, "| LEGACY COMMANDS:", names.length, "| NEW COMMANDS:", modern.length);
  console.log("AUTO-REPLY PLUGINS:", plugins.filter(p => p.auto).length);
  console.log("COMMANDS:", [...names, ...modern].join(", "));
}

// يبني الأقسام للقائمة من الملفات نفسها، ويخفي أقسام الأدمن عن غيره
function buildSections(isAdmin, isDev) {
  const map = new Map();
  for (const p of plugins) {
    if (p.auto || p.hidden) continue;
    if (p.admin && !isAdmin) continue;
    if (p.dev && !isDev) continue;
    const names = p.legacy ? p.usage : (p.commands || []);
    if (!names || !names.length) continue;
    for (const name of names) {
      const key = COMMAND_SECTIONS[name] || (p.category && p.category !== "other" ? p.category : "other");
      if (!map.has(key)) map.set(key, []);
      const list = map.get(key);
      if (!list.some(c => c.name === name)) list.push({ name, admin: !!p.admin });
    }
  }
  const rank = k => (SECTION_ORDER.includes(k) ? SECTION_ORDER.indexOf(k) : SECTION_ORDER.length);
  return [...map.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]))
    .map(([key, cmds]) => ({
      key,
      title: CATEGORY_NAMES[key] || key,
      cmds
    }));
}

// هل الرقم أدمن في الجروب؟
async function isGroupAdmin(sock, jid, sender) {
  try {
    const meta = await sock.groupMetadata(jid);
    const p = meta.participants.find(x => cleanPhone(x.id) === sender);
    return !!p && (p.admin === "admin" || p.admin === "superadmin");
  } catch {
    return false;
  }
}

// الحظر من مكانين: bannedUsers (من الواجهة) و users (من أمر .بان القديم)
function isBanned(sender) {
  return db.bannedUsers.includes(sender) || !!db.users[`${sender}@s.whatsapp.net`]?.banned;
}

function getMessageText(m) {
  const msg = m.message || {};
  return (
    msg.conversation ||
    msg.extendedTextMessage?.text ||
    msg.imageMessage?.caption ||
    msg.videoMessage?.caption ||
    ""
  ).trim();
}

async function handleIncoming(sock, { messages, type }) {
  if (type !== "notify") return;

  const myNumber = cleanPhone(sock.user?.id?.split(":")[0]?.split("@")[0]);

  for (const m of messages) {
    const jid = m.key.remoteJid;
    if (!jid || jid === "status@broadcast") continue;
    // عداد رسايل البوت الفرعي (يظهر في .بوتات و .احصائيات_فرعي)
    if (!m.key.fromMe) {
      const botEntry = sessions.get(myNumber);
      if (botEntry) botEntry.messages = (botEntry.messages || 0) + 1;
    }

    const isGroup = jid.endsWith("@g.us");
    const myLid = stripDevice(sock.user?.lid);
    const isSelfChat = !isGroup && (cleanPhone(jid) === myNumber || (!!myLid && stripDevice(jid) === myLid));

    // ردود البوت نفسه ما نعالجها أبداً
    if (m.key.fromMe && sock.sentIds.has(m.key.id)) continue;

    const sender = m.key.fromMe ? myNumber : cleanPhone(m.key.participant || jid);
    if (isBanned(sender)) continue;
    // إشعارات تغيير البروفايل في القروب (بتتعالج هنا، وما بتدخل الأوامر)
    if (m.messageStubType && handleGroupStub(sock, m)) continue;
    // وضع الإيقاف عند الكل: البوت ما بيرد على أي حد إلا المطور
    if (db.paused && !isDevNumber(sender)) continue;

    let text = getMessageText(m) || tappedText(m);
    if (!text) continue;
    // رد بالرقم على قائمة (القائمة الرئيسية أو لوحة المطور)
    const menuRes = menuState.resolve(`${jid}|${sender}`, text, quotedId(m));
    if (menuRes?.prompt) {
      await sock.sendMessage(jid, { text: menuRes.prompt }, { quoted: m });
      continue;
    }
    if (menuRes?.command) text = menuRes.command;
    // نعد تفاعل الأعضاء في القروبات (لأمر .اكثر)
    if (isGroup && !m.key.fromMe) recordActivity(jid, sender);

    // isOwner: صاحب الرقم المنصّب (يستخدم كل الأوامر في أي شات)
    // isDev:   مطور المنصة (RICO_ADMIN_NUMBERS) للأوامر اللي بتأثر على السيرفر كله
    const isOwner = !!m.key.fromMe || sender === myNumber || (!!myLid && stripDevice(m.key.participant || jid) === myLid);
    const isDev = isDevNumber(sender);
    const isAdmin = isOwner || isDev;

    const firstWord = text.split(/\s+/)[0];
    const hasPrefix = /^[.!\/#]/.test(firstWord);
    const cmdName = firstWord.replace(/^[.!\/#]/, "").toLowerCase();
    const args = text.split(/\s+/).slice(1);
    const body = text.replace(/^[.!\/#]/, "").trim().toLowerCase();

    // كلام صاحب الرقم العادي مع الناس ما نتدخل فيه، بس أوامره (أو الرسائل المحفوظة)
    if (m.key.fromMe && !isSelfChat && !hasPrefix) continue;

    if (hasPrefix) recordCommand(cmdName);

    const reply = t => sock.sendMessage(jid, { text: t }, { quoted: m });
    const ctx = { sock, jid, msg: m, text, sender, args, isAdmin, isOwner, isDev, isGroup, isSelfChat, reply };

    // شكل الفريمورك القديم: m.chat و m.reply و m.mentionedJid
    const legacyM = {
      ...m,
      chat: jid,
      isGroup,
      sender,
      text,
      mentionedJid: m.message?.extendedTextMessage?.contextInfo?.mentionedJid || [],
      reply
    };

    // الكتم والمانع: بيشتغلو على كل رسالة في القروب قبل الأوامر
    if (isGroup && global.ricoModerate) global.ricoModerate(ctx).catch(e => console.error("MODERATE ERROR", e.message));

    let handled = false;

    for (const plugin of plugins) {
      if (plugin.auto) continue; // الردود التلقائية بعد الأوامر

      if (plugin.legacy) {
        // نطابق الأمر كامل (حتى لو أكتر من كلمة) مش بس أول كلمة
        const hit = plugin.command.find(c => body === c || body.startsWith(c + " "));
        if (!hit) continue;
        const legacyArgs = body.slice(hit.length).trim().split(/\s+/).filter(Boolean);
        if (plugin.group && !isGroup) continue;
        if (plugin.admin && !isAdmin) {
          const groupAdmin = isGroup && (await isGroupAdmin(sock, jid, sender));
          if (!groupAdmin) continue;
        }
        handled = true;
        try {
          await plugin.handler(legacyM, {
            conn: sock,
            command: hit,
            args: legacyArgs,
            usedPrefix: hasPrefix ? firstWord[0] : ""
          });
        } catch (e) {
          console.error("PLUGIN RUN ERROR", path.basename(plugin.file), e.message);
          await reply("حصل خطأ في تنفيذ الأمر، جرب تاني.").catch(() => {});
        }
        break;
      }

      if (plugin.dev && !isDev) continue;
      if (plugin.admin && !isAdmin) continue;

      let matched = false;
      if (typeof plugin.match === "function") {
        matched = !!plugin.match(text, ctx);
      } else if (Array.isArray(plugin.commands)) {
        matched = plugin.commands.includes(cmdName);
      }
      if (!matched) continue;

      handled = true;
      try {
        await plugin.run(ctx);
      } catch (e) {
        console.error("PLUGIN RUN ERROR", plugin.name, e.message);
      }
      break;
    }

    // ما في plugin رد: نجرب بدائل الأقسام (.ادمن، .العاب...)
    if (!handled) {
      for (const plugin of plugins) {
        if (!plugin.fallback) continue;
        try {
          if (await plugin.run(ctx)) { handled = true; break; }
        } catch (e) {
          console.error("FALLBACK ERROR", plugin.name, e.message);
        }
      }
    }

    // نقطة + كلمة ما ماشة مع أي أمر: نرد بأنو ما في أمر بالاسم دا
    if (!handled && hasPrefix && /^[\p{L}\p{N}_]+$/u.test(cmdName) && (!m.key.fromMe || isSelfChat)) {
      handled = true;
      await unknownCommand(sock, jid, m, firstWord);
    }

    // ما في أمر مطابق: نجرب الرد التلقائي (مش على رسائلك انت)
    if (!handled && (!m.key.fromMe || isSelfChat)) {
      for (const plugin of plugins) {
        if (!plugin.auto) continue;
        try {
          if (await plugin.run(ctx)) break;
        } catch (e) {
          console.error("AUTO REPLY ERROR", plugin.name, e.message);
        }
      }
    }
  }
}

/* ================= WhatsApp sessions ================= */

// رفع الجلسة لـ Mongo بعد تأخير قصير (عشان ما يرفع مرات كتير مع بعض)
const mongoTimers = new Map();
function scheduleMongoSave(phone) {
  if (!mongoStore.enabled()) return;
  clearTimeout(mongoTimers.get(phone));
  mongoTimers.set(phone, setTimeout(() => {
    mongoStore.saveFolder(phone, sessionPath(phone))
      .catch(e => console.error("MONGO SAVE ERROR", phone, e.message));
  }, 2000));
}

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

  // نتتبع رسايل البوت (عشان ما يرد على نفسه) ونضيف علامة القناة عليها
  sock.sentIds = new Set();
  const rawSend = sock.sendMessage.bind(sock);
  sock.sendMessage = async (jid, content, opts) => {
    const sent = await rawSend(jid, withChannel(content), opts);
    if (sent?.key?.id) {
      sock.sentIds.add(sent.key.id);
      if (sock.sentIds.size > 500) sock.sentIds.delete(sock.sentIds.values().next().value);
    }
    return sent;
  };

  // الفريمورك القديم بيستخدم buttonV2، ولو مش موجودة نرسل نص عادي
  if (!sock.buttonV2) {
    sock.buttonV2 = (jid, opts, extra) =>
      sock.sendMessage(jid, { text: opts.text, footer: opts.footer }, extra);
  }

  sock.ev.on("creds.update", async () => {
    await saveCreds();
    scheduleMongoSave(phone);
  });
  sock.ev.on("groups.update", updates => handleGroupUpdate(sock, updates));

  sock.ev.on("messages.upsert", ev => {
    handleIncoming(sock, ev).catch(e => console.error("HANDLER ERROR", e.message));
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
      current.persistent = true; // من هنا ورايح ما نستسلم أبداً، نفضل نحاول نرجعه
      clearTimeout(current.pairTimer);
      console.log("LINKED", phone);
      registryAdd(phone); // نحفظ الرقم في numbers.json عشان يرجع بعد أي تشغيل

      // لو الجلسة رجعت بعد تشغيل السيرفر (مش ربط جديد): نبعت الترحيب تاني بدون ما نعيد الربط
      const welcomeAgain = !!current.restored;
      current.restored = false;

      (async () => {
        await resolveChannel(sock);

        // رسالة ترحيب لكل ربط جديد، وكمان لكل رجوع بعد تشغيل السيرفر
        if (!db.welcomed.includes(phone) || welcomeAgain) {
          await sleep(1500);
          const origin = pairOrigins.get(phone) || null;
          pairOrigins.delete(phone);
          const to = origin ? origin.jid : `${phone}@s.whatsapp.net`;
          const out = origin?.sock || sock;
          for (let attempt = 1; attempt <= 3; attempt++) {
            try {
              // نقيس الاستجابة بسؤال واتساب عن الرقم (بمهلة 8 ثواني)، ونبني الرسالة بعدها
              const t0 = Date.now();
              await Promise.race([
                sock.onWhatsApp(`${phone}@s.whatsapp.net`).catch(() => {}),
                new Promise(r => setTimeout(r, 8000))
              ]);
              const pingMs = Date.now() - t0;
              const welcome = buildWelcomeText(sock, phone, pingMs);
              const pic = await getProfilePic(sock, [stripDevice(sock.user?.id)]);
              let sentOk = false;
              if (pic) {
                try {
                  await out.sendMessage(to, { image: { url: pic }, caption: welcome });
                  sentOk = true;
                } catch (e) {
                  console.error("WELCOME PIC ERROR", phone, e.message);
                }
              }
              if (!sentOk) await out.sendMessage(to, { text: welcome });
              await sleep(1200); // رسالة القائمة لوحدها عشان ما تتداخل مع الترحيب
              const wSecs = menuSections(true, false);
              const wRes = await out.sendMessage(to, { text: menuPanel(wSecs, { ms: pingMs, user: phone }) });
              menuState.set(`${to}|${phone}`, { kind: "main", count: wSecs.length, msgId: wRes?.key?.id });
              if (!db.welcomed.includes(phone)) {
                db.welcomed.push(phone);
                db.totalConnections++;
              }
              saveDatabase();
              console.log("WELCOME SENT", phone, welcomeAgain ? "(after restore)" : "");
              break;
            } catch (e) {
              console.error("WELCOME ERROR", phone, attempt, e.message);
              await sleep(4000);
            }
          }
        }
      })().catch(e => console.error("OPEN HANDLER ERROR", phone, e.message));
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

      // الرقم اتفتح من مكان تاني بنفس الجلسة: نوقف بدل ما نتخانق معاه
      if (statusCode === DisconnectReason.connectionReplaced) {
        console.log("CONNECTION REPLACED", phone);
        destroySession(phone, false);
        return;
      }

      // الأرقام اللي اتربطت قبل كده (أو رجعت بعد إعادة التشغيل) ما بنوقف محاولات رجوعها
      if (!current.persistent && current.reconnects >= MAX_RECONNECTS) {
        console.log("RECONNECT LIMIT", phone);
        db.failedConnections++;
        destroySession(phone, false);
        saveDatabase();
        return;
      }

      const delay = Math.min(2000 * 2 ** Math.min(current.reconnects, 5), 60000);
      setTimeout(() => {
        const now = sessions.get(phone);
        if (!now || now.sock !== sock) return;
        startSession(phone, now.status, {
          reconnects: now.reconnects + 1,
          persistent: now.persistent
        }).catch(e => console.error("RECONNECT ERROR", phone, e.message));
      }, delay);
    }
  });
}

async function startSession(phone, status = "pending", opts = {}) {
  const sock = await createSocket(phone);
  const previous = sessions.get(phone);
  if (previous?.pairTimer) clearTimeout(previous.pairTimer);

  sessions.set(phone, {
    sock,
    status,
    reconnects: opts.reconnects || 0,
    persistent: !!opts.persistent,
    restored: !!opts.restored,
    pairTimer: null
  });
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
    registryRemove(phone);
  }
}

// بعد أي إعادة تشغيل للسيرفر: كل رقم كان مربوط يرجع تلقائي من غير ما صاحبه يعمل حاجة
async function restoreAllSessions() {
  if (mongoStore.enabled()) {
    try {
      const phones = await mongoStore.restoreAll(SESSION_DIR);
      if (phones.length) saveRegistry([...loadRegistry(), ...phones]);
      console.log("MONGO RESTORE | أرقام:", phones.length);
    } catch (e) {
      console.error("MONGO RESTORE ERROR", e.message);
    }
    setInterval(() => {
      for (const p of sessions.keys()) scheduleMongoSave(p);
    }, 5 * 60 * 1000).unref();
  }
  const dirNames = fs.existsSync(SESSION_DIR) ? fs.readdirSync(SESSION_DIR) : [];
  const names = [...new Set([...dirNames, ...loadRegistry()])];
  console.log("RESTORE START | DATA_DIR:", DATA_DIR, "| sessions folder:", dirNames.length, "| numbers.json:", loadRegistry().length);
  let restored = 0;

  for (const name of names) {
    const phone = cleanPhone(name);
    if (!isValidPhone(phone) || phone !== name) continue;
    if (db.bannedUsers.includes(phone)) continue;

    const credsFile = path.join(sessionPath(phone), "creds.json");
    if (!fs.existsSync(credsFile)) {
      console.log("NO CREDS (القرص مش دائم؟ الرقم محتاج يتربط من جديد)", phone);
      continue;
    }

    // جلسة ما اكتمل ربطها أصلاً: ما فيها فايدة، نمسحها
    try {
      const creds = JSON.parse(fs.readFileSync(credsFile, "utf8"));
      if (!creds.registered) {
        console.log("SKIP UNREGISTERED", phone);
        destroySession(phone, true);
        continue;
      }
    } catch (e) {
      console.error("CREDS READ ERROR", phone, e.message);
      continue;
    }

    try {
      await startSession(phone, "pending", { persistent: true, restored: true });
      restored++;
      console.log("RESTORED", phone);
    } catch (e) {
      console.error("RESTORE ERROR", phone, e.message);
    }
    await sleep(RESTORE_GAP_MS); // نفتحهم واحد واحد عشان واتساب ما يحظر الاتصالات المتزامنة
  }

  console.log("RESTORE DONE", restored, "session(s)");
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
// فولدر plugins في جذر المشروع، فمش متاح للمتصفح أصلاً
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

    db.welcomed = db.welcomed.filter(p => p !== phone);
    saveDatabase();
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
    await startSession(phone, "pending", { persistent: true });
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

// حد المحاولات: 5 محاولات غلط، وبعدين قفل 15 دقيقة للعنوان
const loginFails = new Map(); // ip -> { count, until }
const LOGIN_MAX = 5;
const LOGIN_LOCK_MS = 15 * 60 * 1000;

app.post("/api/developer/login", (req, res) => {
  const ip = req.ip || "unknown";
  const rec = loginFails.get(ip);
  if (rec && rec.until > Date.now()) {
    return res.status(429).json({ message: "جربت كتير، استنى 15 دقيقة وجرب تاني" });
  }
  const hash = crypto.createHash("sha256").update(String(req.body?.password || "")).digest();
  const role = matchRole(hash);
  if (!role) {
    const count = (rec?.count || 0) + 1;
    loginFails.set(ip, count >= LOGIN_MAX
      ? { count: 0, until: Date.now() + LOGIN_LOCK_MS }
      : { count, until: 0 });
    if (loginFails.size > 2000) loginFails.clear();
    return res.status(401).json({ message: "الكود غلط" });
  }
  loginFails.delete(ip);
  const token = crypto.randomBytes(32).toString("hex");
  const maxAge = 12 * 60 * 60 * 1000;
  adminTokens.set(token, Date.now() + maxAge);
  tokenRole.set(token, role);

  const secure = isSecure(req);
  res.cookie("rico_admin", token, {
    httpOnly: true,
    secure,
    sameSite: secure ? "none" : "lax",
    maxAge
  });
  res.json({ success: true, role });
});

// يحدد الدور من الكود: الأساسي من متغير البيئة، والمساعد من القائمة اللي في db.assistants
// كلمة سر المطور الأساسي: لو اتغيرت من اللوحة بتتحفظ في db.mainHash، وإلا بتكون من متغير البيئة
function mainHashBuf() {
  return db.mainHash ? Buffer.from(String(db.mainHash), "hex") : ADMIN_HASH;
}

function matchRole(hash) {
  const mh = mainHashBuf();
  if (mh.length === hash.length && crypto.timingSafeEqual(mh, hash)) return "main";
  for (const a of db.assistants || []) {
    const h = Buffer.from(String(a.hash || ""), "hex");
    if (h.length === hash.length && crypto.timingSafeEqual(h, hash)) return "assistant";
  }
  return null;
}

function roleOf(req) {
  return tokenRole.get(getCookie(req, "rico_admin")) || "assistant";
}

function requireMain(req, res, next) {
  if (roleOf(req) !== "main") return res.status(403).json({ message: "الخاصية دي للمطور الأساسي بس" });
  next();
}

app.get("/api/developer/assistants", requireAdmin, requireMain, (req, res) => {
  res.json((db.assistants || []).map(a => ({ id: a.id, name: a.name })));
});

app.post("/api/developer/assistants", requireAdmin, requireMain, (req, res) => {
  const name = String(req.body?.name || "").trim().slice(0, 30);
  const password = String(req.body?.password || "");
  if (name.length < 2) return res.status(400).json({ message: "اكتب اسم المطور المساعد" });
  if (password.length < 6) return res.status(400).json({ message: "كلمة السر لازم تكون 6 حروف على الأقل" });
  const hash = crypto.createHash("sha256").update(password).digest("hex");
  // ما تتكررش كلمة السر لأي مطور
  if (db.assistants.some(a => a.hash === hash)) return res.status(400).json({ message: "كلمة السر دي مستخدمة قبل كده" });
  db.assistants.push({ id: crypto.randomBytes(6).toString("hex"), name, hash });
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/password", requireAdmin, requireMain, (req, res) => {
  const current = crypto.createHash("sha256").update(String(req.body?.current || "")).digest();
  const mh = mainHashBuf();
  if (current.length !== mh.length || !crypto.timingSafeEqual(current, mh)) {
    return res.status(401).json({ message: "كلمة السر الحالية غلط" });
  }
  const next = String(req.body?.next || "");
  if (next.length < 6) return res.status(400).json({ message: "الكلمة الجديدة لازم تكون 6 حروف على الأقل" });
  db.mainHash = crypto.createHash("sha256").update(next).digest("hex");
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/assistants/remove", requireAdmin, requireMain, (req, res) => {
  const id = String(req.body?.id || "");
  db.assistants = (db.assistants || []).filter(a => a.id !== id);
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/logout", (req, res) => {
  const token = getCookie(req, "rico_admin");
  if (token) { adminTokens.delete(token); tokenRole.delete(token); }
  res.clearCookie("rico_admin", { httpOnly: true, sameSite: "none", secure: true });
  res.json({ success: true });
});

app.get("/api/developer/stats", requireAdmin, (req, res) => {
  res.json({
    role: roleOf(req),
    stability: sessions.size ? Math.round((connectedCount() / sessions.size) * 100) : 100,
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
  db.installLimit = n;
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/adjust", requireAdmin, (req, res) => {
  const delta = Number(req.body?.delta);
  if (!Number.isInteger(delta)) return res.status(400).json({ message: "القيمة غلط" });
  db.installAdjust += delta;
  saveDatabase();
  res.json({ success: true });
});

app.post("/api/developer/maintenance", requireAdmin, (req, res) => {
  db.maintenance = Boolean(req.body?.on);
  saveDatabase();
  res.json({ success: true, maintenance: db.maintenance });
});

app.post("/api/developer/ban", requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  if (!isValidPhone(phone)) return res.status(400).json({ message: "الرقم غير صحيح" });
  if (!db.bannedUsers.includes(phone)) db.bannedUsers.push(phone);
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

// الشكاوي (من الواتساب ومن الموقع) والاقتراحات (من الواتساب) مع رقم الكاتب
app.get("/api/developer/feedback", requireAdmin, (req, res) => {
  if (req.query.kind === "suggestions") {
    return res.json(db.suggestions.slice(-100).reverse().map(x => ({
      src: "واتساب", from: cleanPhone(x.from), text: x.text, t: x.t
    })));
  }
  const wa = db.complaints.map(x => ({ src: "واتساب", from: cleanPhone(x.from), text: x.text, t: x.t }));
  const site = db.support.map(x => ({
    src: "الموقع", from: x.contact || "-", text: x.msg, t: Date.parse(x.at) || 0
  }));
  res.json([...wa, ...site].sort((a, b) => b.t - a.t).slice(0, 100));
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
  console.log(`RICO server running on port ${PORT} | BUILD ${BUILD}`);
  loadPlugins()
    .then(() => (PERSIST_SESSIONS ? restoreAllSessions() : console.log("SESSIONS: الحفظ مقفول، الجلسات مؤقتة")))
    .catch(e => console.error("STARTUP ERROR", e.message));
});

function shutdown() {
  flushDatabase();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", e => console.error("UNHANDLED", e?.message || e));
