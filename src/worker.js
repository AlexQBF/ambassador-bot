// Бот амбассадора Vektor Sigma: голосовое или текст -> саммари
// Telegram -> воркер Cloudflare -> Whisper (Workers AI) -> OpenAI -> ответ в чат

const CODE_VERSION = "1.0 · 1";

const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";
const MAX_FILE_BYTES = 20 * 1024 * 1024; // больше Telegram боту не отдаёт
const TG_LIMIT = 4096;

const SUMMARY_PROMPT = `Ты помощник амбассадора кальянных брендов (компания Vektor Sigma, Армения).
Амбассадор присылает отчёт: наговаривает голосом или пишет текстом. Голос расшифрован автоматически,
поэтому в тексте бывают ошибки распознавания, особенно в названиях брендов, вкусов и заведений.

Сделай саммари отчёта на русском языке:
1. Первая строка: суть отчёта одним-двумя предложениями.
2. Дальше короткие пункты по смыслу: где был и с кем говорил, что сделано, о чём договорились,
   цифры и даты, проблемы и возражения, что нужно сделать дальше.
   Раздел, по которому в отчёте ничего нет, не пиши.

Правила:
- Только то, что есть в отчёте. Ничего не додумывай и не добавляй от себя.
- Цифры, даты, имена и названия сохраняй точно.
- Явную ошибку распознавания в названии исправляй, только если уверен; если не уверен,
  оставь как есть и поставь рядом (?).
- Пиши коротко, без вступлений и без выводов от себя.
- Обычный текст без разметки: без звёздочек, решёток и таблиц. Пункты начинай с «— ».`;

const seenUpdates = new Set(); // защита от повторной доставки (пока жив экземпляр воркера)

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === "/webhook" && request.method === "POST") {
        if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) {
          return new Response("forbidden", { status: 403 });
        }
        const update = await request.json();
        await handleUpdate(update, env);
        return new Response("ok");
      }
      if (url.pathname === "/setup") {
        if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
          return new Response("forbidden", { status: 403 });
        }
        return json(await setup(url, env));
      }
      if (url.pathname === "/check") {
        return json({
          version: CODE_VERSION,
          BOT_TOKEN: !!env.BOT_TOKEN,
          OPENAI_KEY: !!env.OPENAI_KEY,
          WEBHOOK_SECRET: !!env.WEBHOOK_SECRET,
          ALLOWED_IDS: allowedIds(env).length,
          AI: !!env.AI,
        });
      }
      return new Response("Бот амбассадора " + CODE_VERSION);
    } catch (err) {
      console.error("fetch error", err && err.stack ? err.stack : err);
      return new Response("ok"); // Telegram не должен повторять доставку из-за нашей ошибки
    }
  },
};

// ---------- Telegram ----------

async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg || !msg.from || msg.chat.type !== "private") return;

  if (seenUpdates.has(update.update_id)) return;
  seenUpdates.add(update.update_id);
  if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);

  const chatId = msg.chat.id;
  const text = (msg.text || "").trim();

  if (text === "/id") {
    await send(env, chatId, "Ваш номер: " + msg.from.id);
    return;
  }
  if (!allowedIds(env).includes(String(msg.from.id))) {
    await send(env, chatId, "Доступа к боту нет. Ваш номер: " + msg.from.id);
    return;
  }
  if (text === "/start" || text === "/help") {
    await send(env, chatId,
      "Наговорите отчёт голосовым или напишите текстом. В ответ пришлю саммари.");
    return;
  }

  const media = msg.voice || msg.audio || msg.video_note;
  if (!media && !text) {
    await send(env, chatId, "Понимаю голосовые, аудио и текст.");
    return;
  }

  let status = null;
  try {
    let report = text;
    if (media) {
      if (media.file_size && media.file_size > MAX_FILE_BYTES) {
        await send(env, chatId, "Запись слишком большая (больше 20 МБ). Разбейте на части.");
        return;
      }
      status = await send(env, chatId, "🎧 Расшифровываю…");
      report = await transcribe(env, media.file_id);
      if (!report) {
        await send(env, chatId, "Не разобрал речь в записи. Попробуйте ещё раз.");
        return;
      }
    } else {
      await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
    }

    const summary = await summarize(env, report);
    await send(env, chatId, summary, msg.message_id);
    if (media) await sendTranscript(env, chatId, report);
  } catch (err) {
    console.error("handle error", err && err.stack ? err.stack : err);
    await send(env, chatId, "Не получилось: " + shortError(err));
  } finally {
    if (status && status.message_id) {
      await tg(env, "deleteMessage", { chat_id: chatId, message_id: status.message_id });
    }
  }
}

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) console.error("telegram", method, data.description || res.status);
  return data;
}

// Отправка текста; длинный текст режется на части по границам строк
async function send(env, chatId, text, replyTo) {
  let last = null;
  const parts = splitText(String(text || "").trim() || "(пусто)", TG_LIMIT);
  for (let i = 0; i < parts.length; i++) {
    const body = { chat_id: chatId, text: parts[i] };
    if (replyTo && i === 0) {
      body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    }
    const data = await tg(env, "sendMessage", body);
    if (data.ok) last = data.result;
  }
  return last;
}

// Расшифровка сворачиваемой цитатой, чтобы можно было сверить с саммари
async function sendTranscript(env, chatId, transcript) {
  const max = 3500;
  const cut = transcript.length > max ? transcript.slice(0, max) + "…" : transcript;
  await tg(env, "sendMessage", {
    chat_id: chatId,
    parse_mode: "HTML",
    text: "Расшифровка:\n<blockquote expandable>" + escapeHtml(cut) + "</blockquote>",
  });
}

function splitText(text, limit) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

// ---------- Расшифровка: Whisper на Workers AI ----------

async function transcribe(env, fileId) {
  const info = await tg(env, "getFile", { file_id: fileId });
  if (!info.ok || !info.result.file_path) throw new Error("Telegram не отдал файл");
  const res = await fetch(
    `https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
  if (!res.ok) throw new Error("не скачался файл из Telegram (" + res.status + ")");
  const bytes = new Uint8Array(await res.arrayBuffer());

  const input = { audio: toBase64(bytes), language: "ru", vad_filter: true };
  if (env.WHISPER_HINT) input.initial_prompt = env.WHISPER_HINT;
  const out = await env.AI.run(WHISPER_MODEL, input);
  return String((out && out.text) || "").trim();
}

function toBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

// ---------- Саммари: OpenAI ----------

async function summarize(env, report) {
  let instructions = SUMMARY_PROMPT;
  if (env.EXTRA_PROMPT) instructions += "\n\nДополнительно:\n" + env.EXTRA_PROMPT;

  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer " + env.OPENAI_KEY,
    },
    body: JSON.stringify({
      model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
      instructions,
      input: "Отчёт амбассадора:\n\n" + report,
      store: false,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error("OpenAI " + res.status + ": " +
      ((data.error && data.error.message) || "ошибка"));
  }
  const text = outputText(data);
  if (!text) throw new Error("OpenAI вернул пустой ответ");
  return text;
}

function outputText(data) {
  if (typeof data.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }
  const chunks = [];
  for (const item of data.output || []) {
    if (item.type !== "message") continue;
    for (const c of item.content || []) {
      if (c.type === "output_text" && c.text) chunks.push(c.text);
    }
  }
  return chunks.join("\n").trim();
}

// ---------- Служебное ----------

async function setup(url, env) {
  const hook = await tg(env, "setWebhook", {
    url: url.origin + "/webhook",
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message"],
    drop_pending_updates: true,
  });
  const commands = await tg(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Как пользоваться" },
      { command: "id", description: "Мой номер" },
    ],
  });
  return { version: CODE_VERSION, webhook: hook, commands: commands.ok === true };
}

function allowedIds(env) {
  return String(env.ALLOWED_IDS || "").split(/[\s,;]+/).filter(Boolean);
}

function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function shortError(err) {
  return String((err && err.message) || err).slice(0, 300);
}

function json(obj) {
  return new Response(JSON.stringify(obj, null, 2), {
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
