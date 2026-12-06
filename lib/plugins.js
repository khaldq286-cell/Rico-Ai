// تحميل أوامر البوت من كل مجلدات plugins/ وتشغيلها
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { pathToFileURL } = require("url");

const PLUGIN_ROOT = path.join(__dirname, "..", "plugins");
const CACHE_DIR = path.join(__dirname, "..", ".cache", "plugins");
const OWNERS = (process.env.BOT_OWNERS || "").split(",").map(x => x.replace(/\D/g, "")).filter(Boolean);
const CLI = { config: { info: {} } };

const commands = [];      // أوامر بالبادئة: { names, fn, category, file }
const textPlugins = [];   // ملفات بتستقبل كل رسالة: fn(sock, m, text) وترجع true لو ردّت

const jidNum = j => String(j || "").split("@")[0].split(":")[0].replace(/\D/g, "");

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full));
    else if (e.name.endsWith(".js")) out.push(full);
  }
  return out;
}

// الملفات اللي فيها import / export ESM بتتنسخ لـ .mjs عشان Node يقراها
async function loadFile(file) {
  const src = fs.readFileSync(file, "utf8");
  if (/^\s*(export\s+default|import\s)/m.test(src)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const tmp = path.join(CACHE_DIR, crypto.createHash("md5").update(file).digest("hex") + ".mjs");
    fs.writeFileSync(tmp, src);
    const mod = await import(pathToFileURL(tmp).href);
    return mod.default;
  }
  return require(file);
}

async function loadAll() {
  commands.length = 0;
  textPlugins.length = 0;
  const report = { ok: [], failed: [] };

  for (const file of walk(PLUGIN_ROOT)) {
    const rel = path.relative(PLUGIN_ROOT, file);
    const category = rel.includes(path.sep) ? rel.split(path.sep)[0] : "root";
    try {
      const fn = await loadFile(file);
      if (typeof fn !== "function") {
        report.failed.push([rel, "الملف ما بيصدّرش دالة"]);
        continue;
      }
      if (Array.isArray(fn.command) && fn.command.length) {
        commands.push({ fn, category, file: rel, names: fn.command.map(c => String(c).toLowerCase()) });
      } else {
        textPlugins.push({ fn, file: rel });
      }
      report.ok.push(rel);
    } catch (e) {
      report.failed.push([rel, String(e.message).split("\n")[0]]);
    }
  }
  return report;
}

// قايمة أوامر مجلد معين (مثلاً admins)
function listCommands(category) {
  return commands
    .filter(c => c.category === category)
    .map(c => "." + c.names[0]);
}

function buildMessage(sock, raw, text) {
  const jid = raw.key.remoteJid;
  const isGroup = jid.endsWith("@g.us");
  const sender = raw.key.participant || jid;
  const ctx = raw.message?.extendedTextMessage?.contextInfo || {};
  const quotedSender = ctx.participant || null;
  return {
    key: raw.key,
    chat: jid,
    sender,
    fromMe: false,
    isGroup,
    isOwner: OWNERS.includes(jidNum(sender)),
    text,
    mentionedJid: ctx.mentionedJid || [],
    quoted: quotedSender ? { sender: quotedSender, key: { remoteJid: jid, id: ctx.stanzaId, participant: quotedSender } } : null,
    reply: (t, opts = {}) => sock.sendMessage(jid, { text: t, ...opts }, { quoted: raw }),
    react: emoji => sock.sendMessage(jid, { react: { text: emoji, key: raw.key } }),
    delete: () => sock.sendMessage(jid, { delete: raw.key }),
    kick: id => sock.groupParticipantsUpdate(jid, [id], "remove"),
    promote: id => sock.groupParticipantsUpdate(jid, [id], "promote"),
    demote: id => sock.groupParticipantsUpdate(jid, [id], "demote"),
    lid2jid: () => null,
  };
}

async function isGroupAdmin(sock, jid, who) {
  const meta = await sock.groupMetadata(jid);
  const p = meta.participants.find(x => [x.id, x.lid].some(v => v && jidNum(v) === jidNum(who)));
  return !!p && (p.admin === "admin" || p.admin === "superadmin");
}

async function runCommand(entry, sock, m, bot) {
  const fn = entry.fn;
  const needsGroup = fn.group || fn.admin || fn.botAdmin;
  if (needsGroup && !m.isGroup) return m.reply("🪻: الأمر ده للقروبات بس");
  if ((fn.owner || entry.category === "owners") && !m.isOwner) {
    return m.reply("🪻: الأمر ده للمطور بس");
  }
  try {
    if (fn.admin && !m.isOwner && !(await isGroupAdmin(sock, m.chat, m.sender))) {
      return m.reply("🪻: الأمر ده للأدمن بس");
    }
    if (fn.botAdmin) {
      const botId = sock.user?.id || sock.user?.lid || "";
      if (!(await isGroupAdmin(sock, m.chat, botId))) {
        return m.reply("🪻: لازم أكون أدمن في القروب عشان أنفذ الأمر ده");
      }
    }
    await fn(m, { conn: sock, cli: CLI, bot });
  } catch (e) {
    console.error("COMMAND ERROR", entry.names[0], e.message);
    await m.reply("🪻: حصل خطأ وأنا بنفذ الأمر، جرب تاني");
  }
}

// يرجع true لو فيه أمر أو plugin ردّ على الرسالة
async function dispatch(sock, raw, text, bot) {
  const t = text.trim();
  if (!t) return false;
  const m = buildMessage(sock, raw, t);

  if (/^[.!]/.test(t)) {
    const cmd = t.slice(1).split(/\s+/)[0].toLowerCase();
    const entry = commands.find(c => c.names.includes(cmd));
    if (entry) {
      await runCommand(entry, sock, m, bot);
      return true;
    }
  }

  for (const tp of textPlugins) {
    try {
      if (await tp.fn(sock, m, t, bot)) return true;
    } catch (e) {
      console.error("PLUGIN ERROR", tp.file, e.message);
    }
  }
  return false;
}

module.exports = { loadAll, dispatch, listCommands };
