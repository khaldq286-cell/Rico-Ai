// main.js: الاتصال بالواتساب + القائمة + إعادة التوجيه من القناة + جلسات البوتات الفرعية
// الردود والأوامر كلها في الملفات (plugins) عن طريق lib/router.js
require("dotenv").config();
const path = require("path");
const fs = require("fs");
const pino = require("pino");
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");
const { handle } = require("./lib/router");
const subbots = require("./lib/subbots-bridge");

const SESSIONS = path.join(__dirname, "sessions");
const CHANNEL_JID = process.env.CHANNEL_JID || "";   // مثال: 120363xxxxxxxx@newsletter
const CHANNEL_NAME = process.env.CHANNEL_NAME || "";
const MENU_IMAGE = path.join(__dirname, "public", "menu.png");

const forwarded = () => (CHANNEL_JID ? {
  contextInfo: {
    isForwarded: true,
    forwardingScore: 999,
    forwardedNewsletterMessageInfo: { newsletterJid: CHANNEL_JID, newsletterName: CHANNEL_NAME, serverMessageId: 1 },
  },
} : {});

const MENU_TRIGGERS = ["اوامر", "شادو", "شادو بوت", ".اوامر", ".شادو", ".شادو بوت"];
const MENU_TEXT = [
  "ꕤ 𝐒𝐇𝐀𝐃𝐎𝐖 𝐁𝐎𝐓 ꕤ",
  "",
  "◦•●◉✿ حـالة الاتـصال: ✅ شغال ✿◉●•◦",
  "",
  "╭━─━─━─━─━─━─━╮",
  "│ الاقسام: ادمن، اسلام، استيكر، ايديت، ai، العاب │",
  "│ اكتب اسم القسم أو الأمر بنقطة قبله │",
  "╰━─━─━─━─━─━─━╯",
].join("\n");

const sleep = ms => new Promise(r => setTimeout(r, ms));

// يجيب صورة المستخدم اللي كتب الأمر (مع مهلة 4 ثواني)
async function userImage(sock, jid) {
  try {
    return await Promise.race([
      sock.profilePictureUrl(jid, "image"),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 4000)),
    ]);
  } catch {
    return null;
  }
}

async function sendMenu(sock, msg) {
  const jid = msg.key.remoteJid;
  const who = msg.key.participant || jid;
  const quoted = { quoted: msg };
  const img = await userImage(sock, who);
  try {
    if (img) {
      return await sock.sendMessage(jid, { image: { url: img }, caption: MENU_TEXT, ...forwarded() }, quoted);
    }
  } catch (e) {
    console.error("MENU IMAGE ERROR", e.message);
  }
  return sock.sendMessage(jid, { text: MENU_TEXT, ...forwarded() }, quoted);
}

// كل جلسة (البوت الرئيسي أو فرعي) بترد بنفس الراوتر
async function startSession(phone, { pairing = false } = {}) {
  const dir = path.join(SESSIONS, phone);
  fs.mkdirSync(dir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(dir);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    printQRInTerminal: false,
    browser: ["SHADOW BOT", "Chrome", "1.0.0"],
  });
  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", ({ connection, lastDisconnect }) => {
    if (connection === "open") console.log("CONNECTED", phone);
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code !== DisconnectReason.loggedOut) startSession(phone).catch(e => console.error("RECONNECT", e.message));
      else console.log("LOGGED OUT", phone);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      try {
        const text = (msg.message?.conversation || msg.message?.extendedTextMessage?.text || "").replace(/\s+/g, " ").trim();
        if (!msg.key.fromMe && MENU_TRIGGERS.includes(text)) {
          await sendMenu(sock, msg);
          continue;
        }
        await handle(sock, msg);
      } catch (e) {
        console.error("HANDLE ERROR", e.message);
      }
    }
  });

  if (pairing) return sock;
  return sock;
}

// يُستدعى من lib/subbots-bridge: يطلب كود ربط لرقم
async function requestPairing(phone) {
  const sock = await startSession(phone, { pairing: true });
  await sleep(2500);
  if (sock.authState.creds.registered) throw new Error("الرقم ده مرتبط بالفعل");
  const code = await sock.requestPairingCode(phone);
  return code;
}

subbots.install(requestPairing);

// البوت الرئيسي
const MAIN = process.env.BOT_NUMBER || "";
if (MAIN) startSession(MAIN).catch(e => console.error("MAIN START", e.message));
else console.log("ضيف BOT_NUMBER في البيئة عشان البوت الرئيسي يشتغل");
