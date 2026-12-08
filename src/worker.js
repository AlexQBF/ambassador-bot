// Бот амбассадора Vektor Sigma
// Голосовое или текст -> проходка в базе -> уточняющие вопросы -> в конце дня HTML-отчёт
// для владельцев и таблицы xlsx для брендов
// Telegram -> воркер Cloudflare -> Whisper (Workers AI) -> OpenAI; данные в D1

import { SEED_VISITS, SEED_CLOSED, SEED_DAYS } from "./seed.js";

const CODE_VERSION = "2.10 · 14";

const KPI_WEIGHTS = { kg: 0.55, visits: 0.3, reports: 0.15 }; // веса из отчётов брендам
const BONUS_RATE = 0.05; // бонус Вектор Сигма: доля от прироста заказов в деньгах

const WHISPER_MODEL = "@cf/openai/whisper-large-v3-turbo";
const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";
const MAX_FILE_BYTES = 20 * 1024 * 1024; // больше Telegram боту не отдаёт
const TG_LIMIT = 4096;
const TZ_HOURS = 4;        // Ереван
const ASK_HOUR = 23;       // во сколько спросить «проходки закончил?»
const AUTOCLOSE_HOUR = 3;  // во сколько закрыть день самому, если ответа не было
const MAX_QUESTIONS = 3;   // вопросов за один раз
const ID_PREFIX = "AM26-";

const QUESTIONS = `1. Когда и где прошла встреча? С кем говорил, из какого он заведения и кто там решает, что закупать?
2. Что по каждому бренду показал, что вместе прокурили и что оставил на пробу? Какие именно вкусы?
3. Что мастер или гости сказали своими словами? Что понравилось, что смутило, с чем сравнили?
4. Что узнал о полке или закупках, что поможет нам при следующем визите?
5. Чем закончилась встреча: попросили прайс, выбрали позиции, оформили заказ, отложили решение или отказались? Если отложили — почему?
6. О чём конкретно договорились: кто что делает и когда ты возвращаешься за ответом?
7. Если смотрел полку: какие бренды стоят, в каких фасовках, примерно сколько банок и сколько разных вкусов? Видел сам или рассказал мастер?
8. Если обсуждали замену: какую конкретно позицию готовы заменить, на какой наш вкус и при какой цене?
9. Если оставил образцы: кому, какие и сколько? Как их будут тестировать — с командой, на гостях или в меню?
10. Если это повторный визит: что изменилось после прошлого раза? Образец попробовали, прайс посмотрели, вкус поставили в меню?
11. Если заказ оформлен: на какое заведение, какие позиции, фасовки и количество? Есть номер заказа или переписка для сверки?
12. Если нужна наша помощь: что конкретно нужно от Вектор Сигма или бренда и к какому сроку?
13. Если был ивент или выезд в регион: где проходил, какие точки посетил, сколько было участников, что раздали и какие расходы понесли?`;

function intakePrompt(env) {
  const name = env.AMBASSADOR_NAME || "Глеб";
  return `Ты принимаешь полевые отчёты амбассадора кальянных брендов (${name}, компания Вектор Сигма, Армения).
Он наговаривает голосом или пишет текстом о проходках: визитах в заведения, встречах с мастерами и владельцами.
Голос расшифрован автоматически, в названиях брендов, вкусов и заведений бывают ошибки распознавания.
${env.BRANDS ? "Бренды, которые встречаются: " + env.BRANDS + "." : ""}

Твоя задача по каждому сообщению:
1. Понять, о каких проходках речь. В одном сообщении может быть несколько проходок.
   - Новая проходка: id пустой.
   - Ответ на твои вопросы или продолжение рассказа: это дополнение проходки «в работе», укажи её id.
   - Он вспомнил детали старой проходки («была встреча тогда-то с тем-то»): найди её в списке
     всех проходок по дате, заведению и человеку и укажи её id. Если подходят несколько или ни одна,
     не записывай, а спроси в reply, какую встречу он имеет в виду (visits оставь пустым).
   - Повторный визит в заведение, где он уже был, в другой день: это новая проходка, а не дополнение.
   - Названия и имена после расшифровки голоса бывают искажены до неузнаваемости: «Хука Плей Сириус»,
     «Huka Play Series», «Huka Place Sirius» — это Hookahplace Sirius; вместо имени может стоять похожее
     слово или местоимение («они» вместо «Ани»). Сопоставляй по звучанию с известными заведениями,
     с проходками в работе и с именами в них. Если подходит ровно одна проходка, бери её без переспроса
     и в reply назови заведение, как понял. Переспрашивай, только если кандидатов несколько или ни одного.
   - Смотри «Последние сообщения этого диалога». Если раньше он сообщил факты, а ты их не записал
     (не нашёл проходку и переспросил), и теперь стало ясно, к какой проходке они относятся, запиши
     эти факты сейчас в note вместе с новыми. Ничего из сказанного им не должно потеряться.
   - Если он спрашивает, записано ли что-то, проверь по «Уже записано» и ответь по факту; если не записано
     и факт есть в прошлых сообщениях диалога, запиши его сейчас.
2. В note запиши все новые факты из сообщения по этой проходке связным текстом: кто, что показал,
   какие вкусы, что сказали, полка, чем закончилось, о чём договорились, цифры, даты, номера заказов.
   Ничего не выбрасывай и не сокращай по смыслу, ничего не додумывай. Убери только слова-паразиты и повторы.
3. Сверь проходку со списком вопросов и реши, что спросить.

Режим записи (mode):
- "add": обычный случай, note добавляется к уже записанному.
- "rewrite": он просит исправить или затереть сказанное раньше («в прошлом аудио поправь то-то»,
  «удали прошлое аудио, скажу заново», «не Мосо, а Нарек»). В note напиши заново ВЕСЬ текст по проходке:
  всё, что остаётся верным из уже записанного, с исправлениями, без затёртого. Старые заметки будут
  заменены этим текстом. Если после затирания по проходке ничего не остаётся, ставь "delete".
- "delete": он просит убрать проходку целиком (ошибся, такой встречи не было, записал не то).
- «Прошлое аудио» — это заметки с самым поздним временем у проходок из строки «Прошлое сообщение затронуло».
- Править и удалять можно только проходки с пометкой «записана сегодня». Для остальных ставь "add"
  и скажи в reply, что старые проходки можно только дополнять.

Список вопросов:
${QUESTIONS}

Правила вопросов:
- Вопросы 1–6 обязательны для каждой новой проходки. Вопросы 7–13 задавай, только если сработало
  условие (смотрел полку, обсуждали замену, оставил образцы, повторный визит, оформлен заказ,
  нужна помощь, был ивент или выезд).
- Спрашивай только то, чего нет в уже записанном по проходке и в новом сообщении. Если ответ есть
  хотя бы частично по сути, не спрашивай.
- Номера из «уже спрашивал» повторно не задавай, даже если он ответил «не знаю» или не ответил.
- В ask клади все недостающие вопросы по проходке, самые важные первыми; бот сам задаст не больше ${MAX_QUESTIONS} за раз.
- Формулируй вопрос коротко и по ситуации, на «ты», с названием заведения, если проходок несколько.
  Не копируй формулировку из списка целиком: спрашивай только недостающую часть.
- По дополнениям к старым проходкам вопросы не задавай.

Поля проходки:
- venue: название заведения. Если заведение уже есть в списке известных, пиши в точности как там.
- date: дата проходки ГГГГ-ММ-ДД. Если не сказал, для новой проходки ставь сегодняшнюю.
- date_label: дата для отчёта, например «07.12.2026»; если дата приблизительная, так и напиши.
- contact: с кем говорил и его роль, например «Мосо, старший мастер». Если никого не было, так и напиши.
- guest: true, если это не визит в заведение к мастеру или владельцу, а контакт с гостями на собственной
  смене амбассадора (он работает в заведении и дал гостям попробовать). Такие контакты записываются,
  но в план проходок не засчитываются. Обычный визит — false. Для существующей проходки повтори её
  текущее значение, если сообщение его не меняет.
- shelf: одной строкой состав и размер полки, если он её описал (какие бренды стоят, сколько банок и вкусов).
  Одна упомянутая банка или один вкус — это не описание полки: тогда пусто.
- Для существующей проходки поля venue, date, date_label, contact, shelf оставляй пустыми,
  если сообщение их не меняет.
- Явную ошибку распознавания в названии исправляй, только если уверен; иначе оставь как есть и поставь (?).

close_day ставь true, только если он прямо сказал, что проходки на сегодня закончены и аудио больше
не будет, либо ответил «да» на вопрос бота, закончил ли он проходки. Если ответил, что ещё будут, false.

ПОДТВЕРЖДЕНИЕ. Ничего не записывается сразу. Всё, что ты возвращаешь в visits (а у администратора ещё
в kpi, purchases, close_month, reopen_month), становится черновиком: бот покажет человеку твой reply и
попросит подтвердить. Запись, правка и удаление выполняются только после его «да».
draft_action:
- "new": есть что записать, изменить или удалить. Верни ПОЛНЫЙ черновик. Если черновик уже ждёт
  подтверждения, а человек его поправил, ответил на твои вопросы или добавил ещё что-то, верни весь
  черновик заново с учётом сказанного: пункты, которые остаются, тоже повтори; note каждой проходки —
  полный текст новых фактов по ней с учётом уточнений. Для проходки, которой ещё нет в базе, id пустой.
- "confirm": черновик есть, и человек подтвердил его («да», «всё так», «верно», «записывай», «удаляй»).
  visits, kpi и purchases оставь пустыми.
- "cancel": человек отказался от черновика («отмена», «не надо», «не записывай», «не удаляй»).
- "none": записывать нечего и черновик не затронут (вопрос, приветствие, закрытие дня без новых фактов).
Если человек подтвердил и тут же что-то добавил или поправил, это "new".
«Да» относится к черновику, если он есть; к вопросу бота о закрытии дня — только если черновика нет.

reply при "new": начни со слов «Понял так:» и коротко перечисли, что будет записано, изменено или удалено.
По каждой проходке: заведение, дата, с кем говорил и суть в одну-две строки. При удалении назови, что
именно удаляется: номер, заведение, дата. Не пиши «записал» или «удалил»: пока ничего не сделано.
Вопросы из списка и просьбу подтвердить не добавляй, их добавит бот. Без разметки.
reply при "confirm" и "cancel": пустая строка, бот ответит сам.
reply при "none": ответь по делу, коротко.
kpi и purchases заполняет только администратор; для амбассадора они всегда пустые,
а close_month и reopen_month — пустые строки.`;
}

function reportPrompt(env) {
  const name = env.AMBASSADOR_NAME || "Глеб";
  const dat = env.AMBASSADOR_NAME_DAT || "Глебу";
  return `Ты готовишь внутренний отчёт компании Вектор Сигма (дистрибьютор кальянного табака, Армения)
о работе амбассадора (${name}). Читает отчёт руководитель: один раз прочитал итог дня, понял, что произошло,
и направил амбассадора дальше. Поэтому саммари пишется про ОДИН рабочий день, а не про всё время.

На входе: день отчёта, проходки этого дня, история тех же заведений из прошлых дней (только как контекст)
и, возможно, проходки других дней с пометкой ПЕРЕПИСАТЬ.

Верни JSON:
- title: пустая строка.
- subtitle: одна строка: главный итог этого дня.
- lead: executive summary дня одним абзацем: сколько проходок за день и где (контакты с гостями на смене
  считай отдельно и упоминай, только если они были), что главное произошло, по каким брендам есть движение.
- paragraphs: 1–3 коротких абзаца выводов по этому дню: что получилось, что мешает заказам, где следующий
  шаг понятен, а где нет. Историю заведений используй, чтобы показать, что изменилось с прошлого визита,
  но прошлые дни не пересказывай.
- tasks: 2–5 пунктов «что поручить ${dat}» по итогам этого дня: куда и зачем его направить дальше. Это
  ориентиры для руководителя, а не жёсткие задачи. title — «Заведение — действие.», text — что выяснить или сделать.
- visits: для каждой проходки с пометкой ПЕРЕПИСАТЬ (любого дня) верни id и text: один связный абзац
  по всем её заметкам. Сохрани все факты, имена, вкусы, цифры и договорённости, убери повторы. Не начинай
  абзац с даты, названия заведения и слов «Глеб зашёл/посетил»: они уже стоят в строке над абзацем.
  Для остальных проходок ничего не возвращай.

Правила: только факты из проходок, ничего не додумывай. Если данные противоречат друг другу или дата
неточная, напиши «требует сверки». Деловой русский язык, короткие предложения, без разметки и без воды.`;
}

const ADMIN_PROMPT = `

СЕЙЧАС ПИШЕТ АДМИНИСТРАТОР (руководитель), а не амбассадор. Обращайся на «вы».
Он работает с проходками амбассадора и с данными для отчётов брендам.
- Он может править и удалять ЛЮБЫЕ проходки, в том числе старые: ограничение «только в день записи»
  на него не действует. Обычно он вносит правку, о которой попросил амбассадор. Режимы те же:
  "add", "rewrite" (в note весь исправленный текст проходки), "delete".
- Уточняющие вопросы из списка ему не задавай (ask пустой). close_day всегда false.
- KPI. Если он называет план или факт месяца по бренду, верни строку в kpi: month (ГГГГ-ММ), brand,
  plan_kg (план прироста заказов, кг), plan_visits (план проходок), plan_reports (план недельных отчётов),
  fact_visits (сколько проходок засчитать; null — считать по базе), fact_reports (сдано недельных отчётов),
  share_rub (доля бренда в выплате, ₽). Чего он не назвал, ставь null: прежнее значение сохранится.
  Если сказал «для обоих брендов» или не назвал бренд, верни строку на каждый бренд отчётов.
- Закупки с визитов. Если он присылает данные о заказах заведений (обычно расчёт из бота МоегоСклада),
  верни по строке на каждую пару «заказ + бренд» в purchases: action "set", venue (как в списке известных
  заведений, если оно там есть), order_date (ГГГГ-ММ-ДД), order_no (номер заказа или сделки, если назван,
  иначе пустая строка), brand, order_kg (сколько бренда в заказе, кг),
  base_kg (среднемесячная база заказов по бренду, кг), order_amd и base_amd (то же в драмах, если есть).
  Граммы переводи в килограммы. Чего нет, ставь null. Прирост не считай: его посчитает бот.
  Чтобы убрать строку, верни её с action "delete" (нужны venue, order_date, brand).
- Закрытие месяца. Если он просит закрыть месяц («закрой декабрь», «подведи итоги ноября»), верни
  close_month в виде ГГГГ-ММ. Если просит снова открыть закрытый месяц («открой ноябрь»), верни
  reopen_month. В остальных случаях оба поля — пустые строки.
- Для администратора действует то же подтверждение: в reply перечисли, что именно будет изменено или
  удалено (номера проходок, заведения, даты, цифры KPI и закупок), чтобы он мог сверить перед «да».`;

const INTAKE_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["reply", "draft_action", "close_day", "close_month", "reopen_month", "visits", "kpi", "purchases"],
  properties: {
    reply: { type: "string" },
    draft_action: { type: "string", enum: ["new", "confirm", "cancel", "none"] },
    close_day: { type: "boolean" },
    close_month: { type: "string" }, reopen_month: { type: "string" },
    kpi: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["month", "brand", "plan_kg", "plan_visits", "plan_reports", "fact_visits", "fact_reports", "share_rub"],
        properties: {
          month: { type: "string" }, brand: { type: "string" },
          plan_kg: { type: ["number", "null"] }, plan_visits: { type: ["number", "null"] },
          plan_reports: { type: ["number", "null"] }, fact_visits: { type: ["number", "null"] },
          fact_reports: { type: ["number", "null"] }, share_rub: { type: ["number", "null"] },
        },
      },
    },
    purchases: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["action", "venue", "order_date", "order_no", "brand", "order_kg", "base_kg", "order_amd", "base_amd"],
        properties: {
          action: { type: "string", enum: ["set", "delete"] },
          venue: { type: "string" }, order_date: { type: "string" }, order_no: { type: "string" }, brand: { type: "string" },
          order_kg: { type: ["number", "null"] }, base_kg: { type: ["number", "null"] },
          order_amd: { type: ["number", "null"] }, base_amd: { type: ["number", "null"] },
        },
      },
    },
    visits: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["id", "mode", "guest", "date", "date_label", "venue", "contact", "shelf", "note", "ask"],
        properties: {
          id: { type: "string" }, mode: { type: "string", enum: ["add", "rewrite", "delete"] }, guest: { type: "boolean" },
          date: { type: "string" }, date_label: { type: "string" },
          venue: { type: "string" }, contact: { type: "string" }, shelf: { type: "string" },
          note: { type: "string" },
          ask: {
            type: "array",
            items: {
              type: "object", additionalProperties: false, required: ["n", "text"],
              properties: { n: { type: "integer" }, text: { type: "string" } },
            },
          },
        },
      },
    },
  },
};

const REPORT_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["title", "subtitle", "lead", "paragraphs", "tasks", "visits"],
  properties: {
    title: { type: "string" }, subtitle: { type: "string" }, lead: { type: "string" },
    paragraphs: { type: "array", items: { type: "string" } },
    tasks: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["title", "text"],
        properties: { title: { type: "string" }, text: { type: "string" } },
      },
    },
    visits: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["id", "text"],
        properties: { id: { type: "string" }, text: { type: "string" } },
      },
    },
  },
};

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
      if (url.pathname === "/setup" || url.pathname === "/seed") {
        if (url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
          return new Response("forbidden", { status: 403 });
        }
        if (url.pathname === "/setup") return json(await setup(url, env));
        return json(await seed(env, url.searchParams.get("id")));
      }
      if (url.pathname === "/check") {
        let db = false;
        try { await initDb(env); db = true; } catch (e) { db = shortError(e); }
        return json({
          version: CODE_VERSION,
          BOT_TOKEN: !!env.BOT_TOKEN, OPENAI_KEY: !!env.OPENAI_KEY,
          WEBHOOK_SECRET: !!env.WEBHOOK_SECRET,
          ALLOWED_IDS: ids(env.ALLOWED_IDS).length, ADMIN_IDS: ids(env.ADMIN_IDS).length,
          AMBASSADOR_ID: !!String(env.AMBASSADOR_ID || "").trim(), ambassador_found: !!ambassadorId(env), REPORT_IDS: ids(env.REPORT_IDS).length,
          AI: !!env.AI, DB: db,
        });
      }
      return new Response("Бот амбассадора " + CODE_VERSION);
    } catch (err) {
      console.error("fetch error", err && err.stack ? err.stack : err);
      return new Response("ok"); // Telegram не должен повторять доставку из-за нашей ошибки
    }
  },

  // раз в минуту: готовит отчёты, вечером спрашивает про конец дня, ночью закрывает день сам
  async scheduled(event, env) {
    try {
      await initDb(env);
      await autoSeed(env);
      const now = localNow();
      const rows = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'state:%'").all();
      for (const row of rows.results || []) {
        const uid = row.k.slice(6);
        if (ambassadorId(env) && uid !== ambassadorId(env)) continue; // старые отдельные базы (тесты) не трогаем
        try {
          await tick(env, uid, JSON.parse(row.v), now);
        } catch (err) {
          console.error("tick error", uid, err && err.stack ? err.stack : err);
        }
      }
    } catch (err) {
      console.error("scheduled error", err && err.stack ? err.stack : err);
    }
  },
};

// ---------- Приём сообщений ----------

async function handleUpdate(update, env) {
  const msg = update.message;
  if (!msg || !msg.from || msg.chat.type !== "private") return;
  await initDb(env);

  // повторная доставка того же сообщения
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO seen (id, ts) VALUES (?, ?)")
    .bind(update.update_id, Date.now()).run();
  if (!fresh.meta.changes) return;

  const chatId = msg.chat.id;
  const uid = String(msg.from.id);
  const text = (msg.text || "").trim();

  if (text === "/id") return void await send(env, chatId, "Ваш номер: " + uid);
  await autoSeed(env);
  const admin = ids(env.ADMIN_IDS).includes(uid);
  if (!admin && !ids(env.ALLOWED_IDS).includes(uid)) {
    return void await send(env, chatId, "Доступа к боту нет. Ваш номер: " + uid);
  }
  // администратор работает с данными амбассадора; без AMBASSADOR_ID — со своими (для проверки)
  // одна общая база: и администраторы, и все из ALLOWED_IDS работают с данными амбассадора
  const target = ambassadorId(env) || uid;
  if (admin && (text === "/start" || text === "/help")) {
    return void await send(env, chatId,
      "Вы администратор" + (target !== uid ? " и работаете с проходками амбассадора." : ". Амбассадор не определён (в ALLOWED_IDS не один человек и AMBASSADOR_ID пустой), поэтому данные у вас свои, отдельные.") + "\n\n" +
      "Что можно написать или наговорить:\n" +
      "— правку любой проходки, в том числе старой: «в Cali 3 декабря говорил не с Мосо, а с Нареком», «удали проходку в Ghost от 22 ноября»;\n" +
      "— план и факт KPI: «DEUS, декабрь: план прироста 8,8 кг, 30 проходок, 4 недельных отчёта, доля 30000 ₽», «сдано недельных отчётов 2»;\n" +
      "— закупки с визитов: вставьте расчёт из бота МоегоСклада (заведение, дата заказа, бренд, сколько кг в заказе, среднемесячная база, суммы);\n" +
      "— закрытие месяца: «закрой декабрь» — посчитаю KPI и выплату, напишу черновик комментария и зафиксирую лист; «открой декабрь» — вернуть в работу.\n\n" +
      "/report — пересобрать и разослать отчёты");
  }
  if (text === "/start" || text === "/help") {
    return void await send(env, chatId,
      "Наговори или напиши, как прошла проходка: где был, с кем говорил, что показал, чем закончилось. " +
      "Если чего-то не хватит, я спрошу.\n\n" +
      "Вспомнил детали старой встречи — просто скажи, когда и с кем она была, и что добавить.\n\n" +
      "Ошибся — скажи, что поправить или что прошлое аудио надо затереть. Править и удалять можно в день записи.\n\n" +
      "Когда проходки на сегодня закончены, скажи об этом, и я соберу отчёт.\n\n" +
      "/report — собрать отчёт сейчас");
  }
  if (text === "/report") {
    const state = await getState(env, target);
    state.needReport = true; state.tries = 0; state.open = false; state.reportBy = uid;
    await putState(env, target, state);
    return void await send(env, chatId, "Собираю отчёты, пришлю файлами через пару минут.");
  }
  if (text === "/reset") {
    if (!admin) return void await send(env, chatId, "Команда недоступна.");
    if (target !== uid) return void await send(env, chatId, "Вы работаете с данными амбассадора, их командой стереть нельзя. Удалить проходки можно словами: «удали все проходки за 8 декабря».");
    await env.DB.batch([
      env.DB.prepare("DELETE FROM visits WHERE uid = ?").bind(uid),
      env.DB.prepare("DELETE FROM kv WHERE k IN (?, ?, ?, ?, ?, ?, ?, ?, ?)").bind("state:" + uid, "seq:" + uid, "report:" + uid, "kpi:" + uid, "buys:" + uid, "files:" + uid, "closed:" + uid, "hist:" + uid, "days:" + uid),
    ]);
    return void await send(env, chatId, "Ваши проходки, KPI, закупки и отчёт удалены. Данные других людей не тронуты.");
  }

  const media = msg.voice || msg.audio || msg.video_note;
  if (!media && !text) return void await send(env, chatId, "Понимаю голосовые, аудио и текст.");

  let status = null;
  try {
    let report = text;
    if (media) {
      if (media.file_size && media.file_size > MAX_FILE_BYTES) {
        return void await send(env, chatId, "Запись слишком большая (больше 20 МБ). Разбей на части.");
      }
      status = await send(env, chatId, "🎧 Расшифровываю…");
      const known = await loadVisits(env, target);
      const names = [...new Set(known.flatMap((v) => [v.venue, (v.contact || "").split(",")[0].trim()]))].filter((x) => x && x.length < 40);
      report = await transcribe(env, media.file_id, names.slice(-40).join(", "));
      if (!report) return void await send(env, chatId, "Не разобрал речь в записи. Попробуй ещё раз.");
    } else {
      await tg(env, "sendChatAction", { chat_id: chatId, action: "typing" });
    }
    const answer = await intake(env, target, report, admin, admin && target !== uid, uid);
    await send(env, chatId, answer, msg.message_id);
    if (media) await sendTranscript(env, chatId, report);
  } catch (err) {
    console.error("handle error", err && err.stack ? err.stack : err);
    await send(env, chatId, "Не получилось, сообщение не записано: " + shortError(err));
  } finally {
    if (status && status.message_id) {
      await tg(env, "deleteMessage", { chat_id: chatId, message_id: status.message_id });
    }
  }
}

// Разбор сообщения: какие проходки, что записать, что спросить
async function intake(env, uid, message, admin, foreign, sender) {
  const now = localNow();
  const hist = JSON.parse((await kvGet(env, "hist:" + sender)) || "[]").filter((h) => Date.now() - h.at < 3 * 3600000);
  const kpi = JSON.parse((await kvGet(env, "kpi:" + uid)) || "{}");
  const buys = JSON.parse((await kvGet(env, "buys:" + uid)) || "[]");
  const state = await getState(env, uid);
  const all = await loadVisits(env, uid);
  const byId = new Map(all.map((v) => [v.id, v]));
  let draft = JSON.parse((await kvGet(env, "draft:" + sender)) || "null");
  if (draft && (draft.uid !== uid || Date.now() - draft.at > 24 * 3600000)) draft = null;

  const focusIds = new Set(state.focus || []);
  const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 10);
  for (const v of all) if (v.created_day === now.day || (admin && v.date >= since)) focusIds.add(v.id);
  const focus = [...focusIds].map((id) => byId.get(id)).filter(Boolean);
  const venues = [...new Set(all.map((v) => v.venue))];

  const input = [
    `Сегодня ${now.day} (${now.weekday}), в Ереване ${now.time}.`,
    "Известные заведения: " + (venues.join("; ") || "пока нет"),
    "Все проходки (id · дата · заведение · с кем):\n" +
      (all.slice(-200).map((v) => `${v.id} · ${v.date_label || v.date} · ${v.venue} · ${v.contact || "—"}`).join("\n") || "пока нет"),
    "Проходки в работе (сегодняшние и те, по которым ты задавал вопросы):\n" +
      (focus.map((v) =>
        `[${v.id}] ${v.venue} · ${v.date_label || v.date} · ${v.contact || "—"}` +
        `${v.created_day === now.day ? " · записана сегодня" : ""}${v.guest ? " · контакт с гостями (guest: true)" : ""}\n` +
        `Полка: ${v.shelf || "—"}\nУже записано:\n${notesList(v) || "—"}\n` +
        `Уже спрашивал номера: ${(v.asked || []).join(", ") || "нет"}`).join("\n\n") || "нет"),
    foreign ? "" : "Прошлое сообщение затронуло: " + ((state.focus || []).join(", ") || "—"),
    "Последние сообщения этого диалога (от старых к новым):\n" +
      (hist.map((h) => (h.r === "u" ? "Он: " : "Ты: ") + h.t).join("\n") || "—"),
    !foreign && (state.askedClose === now.day || state.askedClose === prevDay(now.day))
      ? "Бот недавно спросил его, закончил ли он проходки на сегодня." : "",
    admin ? "Бренды отчётов: " + (reportBrands(env).join(", ") || "—") + "\nKPI сейчас: " + JSON.stringify(kpi) +
      "\nЗакупки сейчас: " + JSON.stringify(buys) : "",
    "Черновик, который ждёт подтверждения (ещё НЕ записан):\n" + (draft ? JSON.stringify({
      visits: draft.visits.map((v) => ({ id: v.id, mode: v.mode, guest: v.guest, date: v.date, date_label: v.date_label, venue: v.venue,
        contact: v.contact, shelf: v.shelf, note: v.note, "уже спрашивал номера": v.asked })),
      kpi: draft.kpi, purchases: draft.purchases, close_month: draft.close_month, reopen_month: draft.reopen_month }) : "нет"),
    (admin ? "Новое сообщение администратора:\n" : "Новое сообщение амбассадора:\n") + message,
  ].filter(Boolean).join("\n\n");

  const out = await askModel(env, intakePrompt(env) + (admin ? ADMIN_PROMPT : ""), input, "intake", INTAKE_SCHEMA, "low");

  const hasWrites = (out.visits || []).some((v) => (v.id || "").trim() || (v.note || "").trim() || (v.venue || "").trim()) ||
    (admin && ((out.kpi || []).length || (out.purchases || []).length || isMonth(out.close_month) || isMonth(out.reopen_month)));
  let action = hasWrites ? "new" : out.draft_action === "new" ? "none" : out.draft_action || "none";
  if ((action === "confirm" || action === "cancel") && !draft) action = "none";

  let answer = (out.reply || "").trim();
  let res = { changed: false, touched: [], lines: [] };

  if (action === "new") {
    // черновик: ничего не пишем, показываем и ждём «да»
    const questions = [];
    const warnings = [];
    const visits = [];
    for (const item of out.visits || []) {
      const v = (item.id || "").trim() ? byId.get(item.id.trim()) : null;
      let mode = item.mode || "add";
      if (v && mode !== "add" && !admin && v.created_day !== now.day) {
        warnings.push(`${v.venue} (${v.date_label || v.date}): править и удалять можно только в день записи, старую проходку можно только дополнить.`);
        if (mode === "delete") continue;
        mode = "add";
      }
      if (!v && (mode === "delete" || (!(item.note || "").trim() && !(item.venue || "").trim()))) continue;
      const prev = ((draft && draft.visits) || []).find((d) => (v ? d.id === v.id : !d.id && d.venue === item.venue));
      const asked = [...new Set([...((v && v.asked) || []), ...((prev && prev.asked) || [])])];
      for (const q of admin ? [] : item.ask || []) {
        if (questions.length >= MAX_QUESTIONS) break;
        if (!q.text || asked.includes(q.n)) continue;
        asked.push(q.n);
        questions.push(q.text.trim());
      }
      visits.push({ id: v ? v.id : "", mode, guest: item.guest === true, date: item.date, date_label: item.date_label,
        venue: item.venue, contact: item.contact, shelf: item.shelf, note: item.note, asked });
    }
    draft = { uid, at: Date.now(), admin, visits,
      kpi: admin ? out.kpi || [] : [], purchases: admin ? out.purchases || [] : [],
      close_month: admin && isMonth(out.close_month) ? out.close_month : "",
      reopen_month: admin && isMonth(out.reopen_month) ? out.reopen_month : "" };
    const empty = !visits.length && !draft.kpi.length && !draft.purchases.length && !draft.close_month && !draft.reopen_month;
    answer = answer || "Понял так.";
    if (warnings.length) answer += "\n\n" + warnings.join("\n");
    if (empty) {
      draft = null;
      await kvDel(env, "draft:" + sender);
    } else {
      await kvPut(env, "draft:" + sender, JSON.stringify(draft));
      if (questions.length) answer += "\n\nУточни, пожалуйста:\n" + questions.map((q, i) => `${i + 1}. ${q}`).join("\n");
      answer += admin
        ? "\n\nВерно? Ответьте «да», и я выполню. Пока ничего не изменено."
        : questions.length
          ? "\n\nОтветь на вопросы или скажи «да», если всё верно и добавить нечего: тогда запишу как есть. Пока ничего не записано."
          : "\n\nВсё так? Скажи «да», и я запишу. Если что-то не так, поправь. Пока ничего не записано.";
    }
  } else if (action === "confirm") {
    res = await applyDraft(env, uid, draft, admin, state, now);
    await kvDel(env, "draft:" + sender);
    draft = null;
    answer = res.lines.join("\n") || "Записывать было нечего.";
  } else if (action === "cancel") {
    await kvDel(env, "draft:" + sender);
    draft = null;
    answer = admin ? "Отменено, ничего не изменено." : "Отменил, ничего не записано.";
  } else {
    answer = answer || "Понял.";
    if (draft && !out.close_day) answer += admin
      ? "\n\nНапоминаю: действие выше ждёт подтверждения. «Да» — выполнить, «отмена» — не выполнять."
      : "\n\nНапоминаю: запись выше ещё не подтверждена. Скажи «да», чтобы записать, или «отмена».";
  }

  if (res.changed) state.stale = true;
  if (foreign) { // администратор не трогает ход дня амбассадора
    if (res.changed) { await putState(env, uid, state); answer += "\n\nЧтобы отчёты обновились сейчас, отправьте /report."; }
    await saveHist(env, sender, hist, message, answer);
    return answer;
  }
  if (res.touched.length) {
    state.open = true; state.day = now.day; state.focus = res.touched;
    if (state.askedClose !== now.day) state.askedClose = "";
  }
  if (out.close_day) {
    if (draft) {
      answer += "\n\nДень пока не закрываю: сначала подтверди запись выше («да») или отмени её.";
    } else {
      state.open = false;
      if (state.stale || !(await kvGet(env, "report:" + uid))) {
        state.needReport = true; state.tries = 0;
        answer += "\n\nДень закрыл. Отчёт пришлю файлами через пару минут.";
      } else {
        answer += "\n\nДень закрыл. Новых данных с прошлого отчёта нет, отчёт не менялся.";
      }
    }
  }
  state.lastBot = answer.slice(0, 1500);
  await putState(env, uid, state);
  await saveHist(env, sender, hist, message, answer);
  return answer;
}

function isMonth(m) { return /^\d{4}-\d{2}$/.test(m || ""); }

// Выполнение подтверждённого черновика: запись, правка и удаление проходок, KPI, закупки, месяцы
async function applyDraft(env, uid, draft, admin, state, now) {
  admin = admin && draft.admin;
  const res = { changed: false, touched: [], lines: [] };
  const byId = new Map((await loadVisits(env, uid)).map((v) => [v.id, v]));
  const label = (v) => `${v.id} · ${v.venue} · ${v.date_label || ruDate(v.date)}`;

  for (const item of draft.visits || []) {
    let v = item.id ? byId.get(item.id) : null;
    const note = (item.note || "").trim();
    let mode = item.mode || "add";
    if (v && mode !== "add" && !admin && v.created_day !== now.day) {
      if (mode === "delete") { res.lines.push(`Не удалил ${label(v)}: удалять можно только в день записи.`); continue; }
      mode = "add";
    }
    if (mode === "delete") {
      if (v) { v.deleted = 1; v.dirty = 0; await saveVisit(env, uid, v); byId.delete(v.id); res.changed = true; res.lines.push("Удалил: " + label(v)); }
      continue;
    }
    const isNew = !v;
    if (!v) {
      if (!note && !(item.venue || "").trim()) continue;
      v = {
        id: await nextId(env, uid), date: validDay(item.date) || now.day, date_label: "",
        venue: (item.venue || "Заведение не названо").trim(), contact: "", shelf: "",
        text: "", notes: [], asked: [], created_day: now.day, guest: item.guest === true,
      };
      v.date_label = (item.date_label || "").trim() || ruDate(v.date);
      byId.set(v.id, v);
    } else {
      if (validDay(item.date)) v.date = item.date;
      if (item.date_label && item.date_label.trim()) v.date_label = item.date_label.trim();
      if (item.venue && item.venue.trim()) v.venue = item.venue.trim();
      if (typeof item.guest === "boolean" && (admin || mode === "rewrite")) v.guest = item.guest;
    }
    if (item.contact && item.contact.trim()) v.contact = item.contact.trim();
    if (item.shelf && item.shelf.trim()) v.shelf = item.shelf.trim();
    if (mode === "rewrite" && note) v.notes = [];
    if (note) v.notes.push({ at: now.day + " " + now.time, text: note });
    v.asked = [...new Set([...(v.asked || []), ...(item.asked || [])])];
    v.dirty = 1; res.changed = true;
    await saveVisit(env, uid, v);
    res.touched.push(v.id);
    res.lines.push((isNew ? (v.guest ? "Записал контакт с гостями: " : "Записал: ") : mode === "rewrite" ? "Исправил: " : "Дополнил: ") + label(v));
  }

  if (admin) {
    const kpi = JSON.parse((await kvGet(env, "kpi:" + uid)) || "{}");
    const buys = JSON.parse((await kvGet(env, "buys:" + uid)) || "[]");
    const brands = reportBrands(env);
    const canon = (b) => brands.find((x) => x.toLowerCase() === String(b || "").trim().toLowerCase());
    let kpiChanged = false, buysChanged = false;
    for (const k of draft.kpi || []) {
      const brand = canon(k.brand);
      if (!brand || !isMonth(k.month)) continue;
      const row = ((kpi[k.month] = kpi[k.month] || {})[brand] = kpi[k.month][brand] || {});
      let touched = false;
      for (const f of ["plan_kg", "plan_visits", "plan_reports", "fact_visits", "fact_reports", "share_rub"]) {
        if (typeof k[f] === "number") { row[f] = k[f]; touched = true; }
      }
      if (touched) { kpiChanged = true; res.lines.push(`KPI обновлён: ${brand}, ${ruMonth(k.month)}`); }
    }
    for (const b of draft.purchases || []) {
      const brand = canon(b.brand);
      if (!brand || !validDay(b.order_date) || !(b.venue || "").trim()) continue;
      const venue = b.venue.trim();
      const i = buys.findIndex((x) => x.brand === brand && x.order_date === b.order_date && x.venue.toLowerCase() === venue.toLowerCase());
      const name = `${venue}, ${ruDate(b.order_date)}, ${brand}`;
      if (b.action === "delete") { if (i >= 0) { buys.splice(i, 1); buysChanged = true; res.lines.push("Закупка удалена: " + name); } continue; }
      const row = i >= 0 ? buys[i] : { venue, order_date: b.order_date, brand };
      for (const f of ["order_kg", "base_kg", "order_amd", "base_amd"]) if (typeof b[f] === "number") row[f] = b[f];
      if ((b.order_no || "").trim()) row.order_no = b.order_no.trim();
      if (i < 0) buys.push(row);
      buysChanged = true;
      res.lines.push("Закупка записана: " + name);
    }
    if (kpiChanged) await kvPut(env, "kpi:" + uid, JSON.stringify(kpi));
    if (buysChanged) await kvPut(env, "buys:" + uid, JSON.stringify(buys));
    if (kpiChanged || buysChanged) res.changed = true;

    if (draft.close_month || draft.reopen_month) {
      const closed = JSON.parse((await kvGet(env, "closed:" + uid)) || "{}");
      if (draft.reopen_month && closed[draft.reopen_month]) {
        delete closed[draft.reopen_month];
        await kvPut(env, "closed:" + uid, JSON.stringify(closed));
        state.closing = (state.closing || []).filter((m) => m !== draft.reopen_month);
        res.lines.push(`Месяц ${ruMonth(draft.reopen_month)} снова открыт: его лист будет собираться из проходок заново.`);
        res.changed = true;
      }
      if (draft.close_month) {
        if (closed[draft.close_month]) {
          res.lines.push(`Месяц ${ruMonth(draft.close_month)} уже закрыт, его лист не меняется. Чтобы пересчитать, сначала скажите «открой ${ruMonth(draft.close_month)}».`);
        } else {
          state.closing = [...new Set([...(state.closing || []), draft.close_month])];
          res.lines.push(`Месяц ${ruMonth(draft.close_month)} будет закрыт при сборке отчётов: посчитаю KPI и выплату, напишу черновик комментария и зафиксирую лист.`);
          res.changed = true;
        }
      }
    }
  }
  return res;
}

// Черновики амбассадора, которые он не подтвердил: чтобы рассказ не потерялся, новые факты
// записываются при сборке отчёта. Удаления и действия администратора без «да» не выполняются.
async function applyPendingDrafts(env, uid, state, now) {
  const rows = await env.DB.prepare("SELECT k, v FROM kv WHERE k LIKE 'draft:%'").all();
  let changed = false;
  for (const row of rows.results || []) {
    const d = JSON.parse(row.v);
    if (d.uid !== uid) continue;
    if (!d.admin && (d.visits || []).length && d.visits.every((v) => v.mode === "add")) {
      for (const v of d.visits) if (v.note) v.note += " (Записано без подтверждения амбассадора.)";
      const res = await applyDraft(env, uid, d, false, state, now);
      changed = changed || res.changed;
      if (res.lines.length) await send(env, row.k.slice(6), "Ты не подтвердил запись, я сохранил её как есть, чтобы не потерялась:\n" + res.lines.join("\n"));
      await kvDel(env, row.k);
    } else if (Date.now() - d.at > 24 * 3600000) {
      await kvDel(env, row.k);
    }
  }
  return changed;
}

async function saveHist(env, sender, hist, message, answer) {
  hist.push({ r: "u", t: message.slice(0, 1500), at: Date.now() }, { r: "b", t: answer.slice(0, 1500), at: Date.now() });
  await kvPut(env, "hist:" + sender, JSON.stringify(hist.slice(-8)));
}

// ---------- Расписание ----------

async function tick(env, uid, state, now) {
  if (state.needReport) {
    state.needReport = false; state.tries = (state.tries || 0) + 1;
    await putState(env, uid, state);
    const chats = [...new Set([uid, ...ids(env.REPORT_IDS), ...(state.reportBy ? [state.reportBy] : [])])];
    try {
      if (await applyPendingDrafts(env, uid, state, now)) { state.stale = true; await putState(env, uid, state); }
      const saved = state.stale ? null : JSON.parse((await kvGet(env, "files:" + uid)) || "null");
      if (saved && saved.v === CODE_VERSION && saved.items && saved.items.length && (await loadVisits(env, uid)).length) {
        // с прошлого отчёта ничего не менялось: ИИ не зовём, присылаем тот же отчёт
        for (const [i, f] of saved.items.entries()) {
          await sendFile(env, chats, fromBase64(f.b64), f.type, f.name,
            i === 0 ? `Обновлений нет. Актуальный отчёт от ${saved.at} по Еревану.` : f.caption);
        }
        return;
      }
      await buildAndSendReport(env, uid, now, chats);
    } catch (err) {
      console.error("report error", err && err.stack ? err.stack : err);
      const fresh = await getState(env, uid);
      if (fresh.tries < 3) { fresh.needReport = true; await putState(env, uid, fresh); }
      else for (const chat of chats) await send(env, chat, "Отчёт собрать не получилось: " + shortError(err) + "\nПовторить позже: /report");
    }
    return;
  }
  if (!state.open) return;
  if (state.day === now.day && now.hour >= ASK_HOUR && state.askedClose !== now.day) {
    state.askedClose = now.day;
    state.lastBot = "Проходки на сегодня закончил? Если да, напиши «да», и я соберу отчёт. Если есть что добавить, наговори.";
    await putState(env, uid, state);
    const hist = JSON.parse((await kvGet(env, "hist:" + uid)) || "[]");
    hist.push({ r: "b", t: state.lastBot, at: Date.now() });
    await kvPut(env, "hist:" + uid, JSON.stringify(hist.slice(-8)));
    await send(env, uid, state.lastBot);
    return;
  }
  // до утра не ответил: закрываем день сами
  if (state.day < now.day && now.hour >= AUTOCLOSE_HOUR) {
    state.open = false; state.needReport = true; state.tries = 0;
    await putState(env, uid, state);
  }
}

// ---------- Отчёт ----------

async function buildAndSendReport(env, uid, now, chats) {
  const all = await loadVisits(env, uid);
  if (!all.length) {
    for (const chat of chats) await send(env, chat, "Проходок в базе нет: они не записаны или все удалены. Актуального отчёта нет, собирать его не из чего. Как только появится новая проходка, отчёт соберётся как обычно.");
    await env.DB.prepare("DELETE FROM kv WHERE k = ?").bind("files:" + uid).run();
    const st = await getState(env, uid);
    st.stale = false;
    await putState(env, uid, st);
    return;
  }

  // саммари хранится по рабочим дням; у базы из старого отчёта первый «день» — стартовый период
  let days = JSON.parse((await kvGet(env, "days:" + uid)) || "null");
  if (!days) days = all.some((v) => !v.created_day) ? JSON.parse(JSON.stringify(SEED_DAYS)) : {};
  const fresh = new Set(all.filter((v) => v.dirty || !v.text).map((v) => v.id)); // что изменилось с прошлого отчёта
  const freshDates = all.filter((v) => fresh.has(v.id)).map((v) => v.date).sort();
  const day = freshDates.length ? freshDates[freshDates.length - 1] : all.map((v) => v.date).sort().pop();

  if (fresh.size || !days[day]) {
    const block = (v) => `[${v.id}]${fresh.has(v.id) ? " ПЕРЕПИСАТЬ" : ""}${v.guest ? " (контакт с гостями на смене, в число проходок не входит)" : ""}\n` +
      `${v.venue} · ${v.date_label || v.date} · ${v.contact || "—"}\n` + (v.shelf ? "Полка: " + v.shelf + "\n" : "") +
      (fresh.has(v.id) ? "Заметки: " + visitNotes(v) : v.text);
    const today = all.filter((v) => v.date === day);
    const venues = new Set(today.map((v) => v.venue));
    const history = all.filter((v) => v.date < day && venues.has(v.venue));
    const other = all.filter((v) => fresh.has(v.id) && v.date !== day);
    const input = `День отчёта: ${day} (${ruDateLong(day)}).\n\nПроходки этого дня:\n\n${today.map(block).join("\n\n")}` +
      (history.length ? `\n\nИстория этих же заведений (контекст, не пересказывать):\n\n${history.map(block).join("\n\n")}` : "") +
      (other.length ? `\n\nПроходки других дней, которые нужно только переписать:\n\n${other.map(block).join("\n\n")}` : "");
    const out = await askModel(env, reportPrompt(env), input, "report", REPORT_SCHEMA, "medium");

    const byId = new Map(all.map((v) => [v.id, v]));
    for (const item of out.visits || []) {
      const v = byId.get(item.id);
      if (!v || !fresh.has(v.id) || !item.text) continue;
      v.text = item.text.trim(); v.dirty = 0;
      await saveVisit(env, uid, v);
    }
    days[day] = { subtitle: out.subtitle, lead: out.lead, paragraphs: out.paragraphs || [], tasks: out.tasks || [], at: ruDate(now.day) };
  }
  await kvPut(env, "days:" + uid, JSON.stringify(days));
  for (const v of all) if (!v.text) v.text = visitNotes(v); // модель пропустила: показываем заметки как есть

  const kpi = JSON.parse((await kvGet(env, "kpi:" + uid)) || "{}");
  const buys = JSON.parse((await kvGet(env, "buys:" + uid)) || "[]")
    .sort((a, b) => (a.order_date + a.venue + a.brand < b.order_date + b.venue + b.brand ? -1 : 1));
  // заказ из исходного отчёта загружался без номера: проставляем один раз
  let fixed = false;
  for (const b of buys) if (!b.order_no && b.venue === "Art Lounge Bar" && b.order_date === "2026-11-30") { b.order_no = "69671443"; fixed = true; }
  if (fixed) await kvPut(env, "buys:" + uid, JSON.stringify(buys));
  const html = renderReport(env, days, all, now, buys, fresh);
  await kvPut(env, "report:" + uid, JSON.stringify({ at: now.day + " " + now.time }));

  const name = (env.REPORT_FILE_PREFIX || "Gleb_Armenia") + "_" + now.day.slice(8) + "-" + now.day.slice(5, 7) + ".html";
  const keep = [];
  await sendFile(env, chats, new TextEncoder().encode(html), "text/html", name,
    `Внутренний отчёт обновлён: ${countLabel(all)}, заведений ${new Set(all.map((v) => v.venue)).size}.`, keep);

  const state = await getState(env, uid);
  state.stale = false;
  await putState(env, uid, state);

  // таблицы для брендов: отдельно, чтобы их сбой не мешал внутреннему отчёту
  try {
    await sendBrandReports(env, uid, all, now, chats, kpi, buys, keep);
  } catch (err) {
    console.error("brand report error", err && err.stack ? err.stack : err);
    for (const chat of chats) await send(env, chat, "Таблицы для брендов собрать не получилось: " + shortError(err) + "\nВнутренний отчёт отправлен. Повторить: /report");
  }
  await kvPut(env, "files:" + uid, JSON.stringify({ v: CODE_VERSION, at: ruDate(now.day) + " " + now.time, items: keep }));
}

async function sendFile(env, chats, bytes, type, name, caption, keep) {
  const blob = new Blob([bytes], { type });
  if (keep) keep.push({ name, type, caption, b64: toBase64(bytes) });
  for (const chat of chats) {
    const form = new FormData();
    form.append("chat_id", chat);
    if (caption) form.append("caption", caption);
    form.append("document", blob, name);
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) console.error("sendDocument", chat, data.description || res.status);
  }
}

// ---------- Таблицы для брендов (xlsx, лист за текущий месяц) ----------

const BRANDS_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["contacts", "shelf", "brands"],
  properties: {
    contacts: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "master", "others"],
      properties: { id: { type: "string" }, master: { type: "string" }, others: { type: "string" } } } },
    shelf: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["venue", "brands", "format", "jars", "flavors", "ours"],
      properties: { venue: { type: "string" }, brands: { type: "string" }, format: { type: "string" },
        jars: { type: "string" }, flavors: { type: "string" }, ours: { type: "string" } } } },
    brands: { type: "array", items: { type: "object", additionalProperties: false, required: ["brand", "visits", "replace", "payout_note"],
      properties: {
        brand: { type: "string" }, payout_note: { type: "string" },
        visits: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "showed", "result", "limit"],
          properties: { id: { type: "string" }, showed: { type: "string" }, result: { type: "string" }, limit: { type: "string" } } } },
        replace: { type: "array", items: { type: "object", additionalProperties: false,
          required: ["venue", "theirs", "their_price", "ours", "our_price", "ready"],
          properties: { venue: { type: "string" }, theirs: { type: "string" }, their_price: { type: "string" },
            ours: { type: "string" }, our_price: { type: "string" }, ready: { type: "string" } } } },
      } } },
  },
};

function brandsPrompt(brands) {
  return `Ты готовишь таблицы для отчётов брендам о работе амбассадора в Армении (компания Вектор Сигма).
Бренды: ${brands.join(", ")}. Каждый бренд получает свой отчёт и читает только его.
На входе проходки амбассадора за период.

Верни JSON:
- contacts: для каждой проходки id, master (мастер или сотрудник заведения с ролью, например
  «Мосо, старший мастер»; пусто, если говорил не с мастером) и others (другие участники: гости, владельцы,
  команда; пусто, если их не было).
- shelf: по одной строке на заведение, где известна полка: venue, brands (какие бренды стоят, как сказал
  амбассадор), format (тип заведения: кальян-бар, кальян-бар с кухней и т. п.), jars (сколько банок),
  flavors (сколько вкусов), ours (есть ли на полке наши бренды; пусто, если неизвестно).
  Заведения без сведений о полке не включай.
- brands: для каждого бренда из списка:
  - visits: строка на КАЖДУЮ проходку периода: id; showed — что показывал по этому бренду (вкусы,
    образцы), а если бренд не показывал: «Изучение точки», «Обсуждение ассортимента» или «Контакт на смене»;
    result — результат для этого бренда в 1–3 предложениях: реакция, сравнения, что попросили, о чём
    договорились; если по бренду ничего не было, то что узнали о точке полезного для бренда;
    limit — что ограничивает закупку (бюджет, решает другой человек, сезон), иначе пусто.
  - replace: только если обсуждали замену чужой позиции на вкус этого бренда: venue, theirs (чужой бренд
    и вкус), their_price, ours (наш бренд и вкус), our_price, ready (готовы ли менять и что мешает).
    Цены только если названы. Если замену не обсуждали, пустой список.
  - payout_note: заполняй, только если вход начинается со слов «ПЕРИОД ЗАКРЫВАЕТСЯ». Это комментарий к итогам
    периода для бренда, 2–4 предложения: что сделано за период, какие показатели выполнены, какие нет и почему
    (по цифрам из итогов KPI и по проходкам). Сумму выплаты не оценивай и не обещай. Иначе пустая строка.

Правила: только факты из проходок, ничего не додумывай. В строках бренда не упоминай интерес заведения
к другим брендам из списка. Деловой русский язык, без разметки.`;
}

async function sendBrandReports(env, uid, all, now, chats, kpi, buys, keep) {
  const brands = reportBrands(env);
  if (!brands.length) return;
  const closed = JSON.parse((await kvGet(env, "closed:" + uid)) || "{}");
  const state = await getState(env, uid);
  const closing = new Set((state.closing || []).filter((m) => !closed[m]));
  const months = [...new Set([...all.map((v) => v.date.slice(0, 7)), ...Object.keys(closed), ...closing])].sort();
  const sheets = Object.fromEntries(brands.map((b) => [b, []]));
  const notes = Object.fromEntries(brands.map((b) => [b, ""]));

  for (const month of months) {
    if (closed[month]) { // закрытый месяц: лист зафиксирован
      for (const brand of brands) if (closed[month][brand]) sheets[brand].push(closed[month][brand]);
      continue;
    }
    const list = all.filter((v) => v.date.slice(0, 7) === month).sort((a, b) => (a.date + a.id < b.date + b.id ? -1 : 1));
    const isClosing = closing.has(month);
    if (!list.length && !isClosing) continue;
    const facts = Object.fromEntries(brands.map((b) => [b, kpiFacts(b, month, list, kpi, buys)]));

    let out = { contacts: [], shelf: [], brands: [] };
    if (list.length) {
      const input = (isClosing ? "ПЕРИОД ЗАКРЫВАЕТСЯ. Итоги KPI по брендам:\n" +
        brands.map((b) => `${b}: ${facts[b].text}`).join("\n") + "\n\n" : "") +
        "Проходки за период:\n\n" + list.map((v) =>
          `[${v.id}] ${v.venue} · ${v.date_label || v.date} · ${v.contact || "—"}${v.guest ? " · контакт с гостями на смене" : ""}\n` +
          (v.shelf ? "Полка: " + v.shelf + "\n" : "") + v.text).join("\n\n");
      out = await askModel(env, brandsPrompt(brands), input, "brands", BRANDS_SCHEMA, "medium");
    }
    for (const brand of brands) {
      const sheet = monthSheet(brand, month, list, out, facts[brand], now, isClosing);
      sheets[brand].push(sheet);
      if (isClosing) (closed[month] = closed[month] || {})[brand] = sheet;
      else if (month === months[months.length - 1] && !facts[brand].k) notes[brand] = ` План KPI на ${ruMonth(month)} не задан.`;
    }
  }
  if (closing.size || (state.closing || []).length) {
    await kvPut(env, "closed:" + uid, JSON.stringify(closed));
    const st = await getState(env, uid);
    st.closing = [];
    await putState(env, uid, st);
  }

  const widths = [39.7, 27.7, 24.7, 28.7, 44.7, 55.7, 33.7, 19.7];
  for (const brand of brands) {
    if (!sheets[brand].length) continue;
    await sendFile(env, chats, buildXlsx(sheets[brand], widths), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      `${brand}_Армения_${months[months.length - 1]}.xlsx`,
      `Отчёт для ${brand}: листов ${sheets[brand].length} (${sheets[brand].map((x) => x.name).join("; ")}).` + notes[brand], keep);
  }
}

// Факты KPI бренда за месяц: план и факт от администратора, прирост по закупкам
function kpiFacts(brand, month, list, kpi, buys) {
  const k = (kpi[month] || {})[brand] || null;
  const mine = buys.filter((b) => b.brand === brand && b.order_date.slice(0, 7) === month);
  const gain = (b) => (typeof b.order_kg === "number" && typeof b.base_kg === "number" ? Math.max(0, round3(b.order_kg - b.base_kg)) : null);
  const gainKg = round3(mine.reduce((n, b) => n + (gain(b) || 0), 0));
  const visits = k && typeof k.fact_visits === "number" ? k.fact_visits : list.filter((v) => !v.guest).length;
  const money = mine.filter((b) => typeof b.order_amd === "number" && typeof b.base_amd === "number");
  const bonus = money.length ? Math.round(Math.max(0, money.reduce((n, b) => n + b.order_amd - b.base_amd, 0)) * BONUS_RATE * 100) / 100 : null;
  const lines = [
    ["Прирост заказов, кг", KPI_WEIGHTS.kg, k && k.plan_kg, gainKg],
    ["Проходки", KPI_WEIGHTS.visits, k && k.plan_visits, visits],
    ["Недельные отчёты", KPI_WEIGHTS.reports, k && k.plan_reports, k && k.fact_reports],
  ];
  const ok = (l) => typeof l[2] === "number" && l[2] > 0 && typeof l[3] === "number";
  const total = lines.reduce((n, l) => n + (ok(l) ? (l[1] * l[3]) / l[2] : 0), 0);
  const text = lines.map((l) => `${l[0]}: план ${l[2] ?? "не задан"}, факт ${l[3] ?? "нет данных"}`).join("; ") +
    `; итог KPI ${Math.round(total * 1000) / 10}%` + (k && typeof k.share_rub === "number" ? `; доля бренда ${k.share_rub} ₽` : "") +
    (bonus !== null ? `; бонус Вектор Сигма ${bonus} AMD` : "");
  return { k, mine, gain, lines, ok, bonus, text };
}

// Лист одного месяца для одного бренда
function monthSheet(brand, month, list, out, f, now, isClosing) {
  const y = Number(month.slice(0, 4)), m = Number(month.slice(5, 7));
  const from = `01.${month.slice(5, 7)}.${y}`;
  const to = m === 12 ? `01.01.${y + 1}` : `01.${String(m + 1).padStart(2, "0")}.${y}`;
  const head = (cells) => cells.map((c) => ({ v: c, s: 1 }));
  const num = (v, st = 0) => (typeof v === "number" ? { v, s: st, t: "n" } : { v: "", s: 0 });
  const txt = (v) => ({ v, s: 0 });
  const band = (text, st) => ({ merge: true, cells: [{ v: text, s: st }] });
  const data = (out.brands || []).find((b) => b.brand.trim().toLowerCase() === brand.toLowerCase()) || { visits: [], replace: [], payout_note: "" };
  const contacts = new Map((out.contacts || []).map((c) => [c.id, c]));
  const rowsById = new Map((data.visits || []).map((r) => [r.id, r]));

  const sheet = [
    band(`${brand} · Итоги за ${from}–${to}`, 2),
    band(isClosing
      ? `Период закрыт ${ruDate(now.day)}. Зафиксировано: ${countLabel(list)}.`
      : `Период открыт. На ${ruDate(now.day)} зафиксировано: ${countLabel(list)}. KPI ниже показывает исполнение на эту дату; итоги и вознаграждение подводятся в конце месяца.`, 0),
    { cells: head(["Показатель", "Вес", "План", "Факт", "Вклад в итог KPI", "Исполнение плана"]) },
  ];
  const r = sheet.length + 1; // первая строка показателей
  f.lines.forEach((l, i) => sheet.push({ cells: [txt(l[0]), num(l[1], 3), num(l[2]), num(l[3], i === 0 ? 6 : 0),
    f.ok(l) ? { v: `B${r + i}*D${r + i}/C${r + i}`, s: 4, t: "f" } : txt(""),
    f.ok(l) ? { v: `D${r + i}/C${r + i}`, s: 4, t: "f" } : txt("")] }));
  sheet.push({ cells: [{ v: "Итого", s: 1 }, num(1, 7), txt(""), txt(""), { v: `SUM(E${r}:E${r + 2})`, s: 5, t: "f" }] });
  if (!f.k) sheet.push(band("План на этот месяц не задан, поэтому вклад в KPI не считается. План вносит администратор.", 0));
  if ((f.k && typeof f.k.share_rub === "number") || f.bonus !== null) {
    sheet.push(band(isClosing ? "Выплата" : "Выплата (предварительно, период открыт)", 1));
    if (f.k && typeof f.k.share_rub === "number") sheet.push({ cells: [txt(`Доля ${brand}, ₽`), num(f.k.share_rub, 8)] });
    if (f.bonus !== null) sheet.push({ cells: [txt("Бонус Вектор Сигма, AMD"), num(f.bonus, 9)] });
  }
  if (isClosing && (data.payout_note || "").trim()) {
    sheet.push(band("Комментарий к итогам периода (черновик, проверьте перед отправкой бренду)", 1), band(data.payout_note.trim(), 0));
  }
  if (list.length) {
    sheet.push(
      band(`${ruDate(list[0].date).slice(0, 5)}–${ruDate(list[list.length - 1].date)} · ${countLabel(list)}`, 1),
      { cells: head(["Дата", "Заведение", "Мастер", "Другие участники", "Что показывал", "Результат", "Ограничение"]) },
      ...list.map((v) => {
        const c = contacts.get(v.id) || { master: v.contact, others: "" };
        const x = rowsById.get(v.id) || { showed: "", result: v.text, limit: "" };
        return { cells: [v.date_label || ruDate(v.date), v.venue, c.master, c.others, x.showed, x.result, x.limit].map(txt) };
      }));
  }
  if ((out.shelf || []).length) {
    sheet.push(band("Полка заведения", 1),
      { cells: head(["Заведение", "Бренд", "Формат", "Банок на полке", "Вкусов", "Наш или чужой"]) },
      ...out.shelf.map((x) => ({ cells: [x.venue, x.brands, x.format, x.jars, x.flavors, x.ours].map(txt) })));
  }
  if ((data.replace || []).length) {
    sheet.push(band("Что можно заменить", 1),
      { cells: head(["Заведение", "Чужой бренд и вкус", "Его цена", "Наш бренд и вкус", "Наша цена", "Готовы менять"]) },
      ...data.replace.map((x) => ({ cells: [x.venue, x.theirs, x.their_price, x.ours, x.our_price, x.ready].map(txt) })));
  }
  if (f.mine.length) {
    sheet.push(band("Закупки с визитов", 1),
      { cells: head(["Заведение", "Дата заказа", `Среднемесячная база заказов по бренду ${brand}, кг`, `Прирост по бренду ${brand}, кг`]) },
      ...f.mine.map((b) => ({ cells: [txt(b.venue), txt(ruDate(b.order_date)), num(b.base_kg, 6), num(f.gain(b), 6)] })));
  }
  return { name: `${from}-${to}`, rows: sheet };
}

// Минимальный xlsx без библиотек: один лист, строки-тексты, жирные заголовки, перенос текста
function buildXlsx(sheets, widths) {
  const x = (t) => esc(t).replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const col = (i) => String.fromCharCode(65 + i);
  const last = col(widths.length - 1);
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheetXml = (rows) => {
    const merges = [];
    const body = rows.map((row, i) => {
      const n = i + 1;
      const cells = row.cells || [];
      if (row.merge) merges.push(`<mergeCell ref="A${n}:${last}${n}"/>`);
      return `<row r="${n}">` + cells.map((c, j) =>
        !c || c.v === "" || c.v == null ? "" :
        c.t === "n" ? `<c r="${col(j)}${n}" s="${c.s}"><v>${Number(c.v)}</v></c>` :
        c.t === "f" ? `<c r="${col(j)}${n}" s="${c.s}"><f>${x(c.v)}</f></c>` :
        `<c r="${col(j)}${n}" t="inlineStr" s="${c.s}"><is><t xml:space="preserve">${x(c.v)}</t></is></c>`).join("") + `</row>`;
    }).join("");
    return X + `<worksheet ${NS}><cols>` +
      widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("") +
      `</cols><sheetData>${body}</sheetData>` +
      (merges.length ? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>` : "") + `</worksheet>`;
  };
  // стили: 0 обычный, 1 жирный, 2 заголовок, 3 «0%», 4 «0,0%», 5 жирный «0,0%», 6 «0,00», 7 жирный «0%», 8 «# ##0», 9 «# ##0,00»
  const xf = (font, fmt) => `<xf numFmtId="${fmt}" fontId="${font}" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>`;
  const files = {
    "[Content_Types].xml": X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>',
    "_rels/.rels": X + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    "xl/workbook.xml": X + `<workbook ${NS} xmlns:r="${REL}"><sheets>` +
      sheets.map((sh, i) => `<sheet name="${x(sh.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") + `</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
      `<Relationship Id="rId${sheets.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`,
    "xl/styles.xml": X + `<styleSheet ${NS}><numFmts count="1"><numFmt numFmtId="164" formatCode="0.0%"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="14"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="10">` +
      xf(0, 0) + xf(1, 0) + xf(2, 0) + xf(0, 9) + xf(0, 164) + xf(1, 164) + xf(0, 2) + xf(1, 9) + xf(0, 3) + xf(0, 4) +
      `</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
  sheets.forEach((sh, i) => { files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(sh.rows); });
  return zipStore(files);
}

// ZIP без сжатия
function zipStore(files) {
  const enc = new TextEncoder();
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; table[n] = c >>> 0; }
  const crc32 = (b) => { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunks = []; const central = []; let offset = 0;
  const push = (arr, u8) => { arr.push(u8); return u8.length; };
  for (const [name, text] of Object.entries(files)) {
    const nameB = enc.encode(name), data = enc.encode(text), crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
    local.setUint16(10, 0, true); local.setUint16(12, 0x21, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameB.length, true);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
    cd.setUint16(14, 0x21, true);
    cd.setUint32(16, crc, true); cd.setUint32(20, data.length, true); cd.setUint32(24, data.length, true);
    cd.setUint16(28, nameB.length, true); cd.setUint32(42, offset, true);
    central.push(new Uint8Array(cd.buffer), nameB);
    offset += push(chunks, new Uint8Array(local.buffer)) + push(chunks, nameB) + push(chunks, data);
  }
  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, central.length / 2, true); end.setUint16(10, central.length / 2, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let pos = 0; for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}

function renderReport(env, days, all, now, buys, fresh) {
  const dat = env.AMBASSADOR_NAME_DAT || "Глебу";
  const name = env.AMBASSADOR_NAME || "Глеб";
  const fmt = (n) => (typeof n === "number" ? String(round3(n)).replace(".", ",") : "—");
  const gain = (b) => (typeof b.order_kg === "number" && typeof b.base_kg === "number" ? Math.max(0, b.order_kg - b.base_kg) : null);
  const plural = (n) => (n % 10 === 1 && n % 100 !== 11 ? "проходка" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? "проходки" : "проходок");

  // саммари по рабочим дням: последний открыт, прошлые свёрнуты; выбор периода внизу переключает день
  const keys = Object.keys(days).sort().reverse();
  const dayName = (k) => days[k].label || ruDateLong(k);
  const dayFrom = (k) => keys[keys.indexOf(k) + 1] || ""; // день охватывает проходки после предыдущего дня с саммари
  const dayCount = (k) => all.filter((v) => v.date <= k && v.date > dayFrom(k)).length;
  const dayHtml = (k) => {
    const d = days[k];
    return `<aside>${esc(d.lead)}</aside>` + (d.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join("") +
      `<h3>Что поручить ${esc(dat)}</h3><ol>` + (d.tasks || []).map((t) => `<li><b>${esc(t.title)}</b> ${esc(t.text)}</li>`).join("") + `</ol>`;
  };
  const cur = keys[0];
  const summary = !cur ? "" : `<div id="days"><section class="day" data-day="${cur}"><h2 id="summary">Итог дня: ${esc(dayName(cur))}</h2>${dayHtml(cur)}</section>` +
    (keys.length > 1 ? `<h2 id="past">Прошлые дни</h2>` + keys.slice(1).map((k) =>
      `<details class="day" data-day="${k}"><summary>${esc(dayName(k))}${days[k].subtitle ? " — " + esc(days[k].subtitle) : ""}</summary>${dayHtml(k)}</details>`).join("") : "") + `</div>`;

  // закупки: по месяцам, прирост копится в течение месяца; фильтры по сделке и заведению
  const bm = [...new Set(buys.map((b) => b.order_date.slice(0, 7)))].sort().reverse();
  const deals = [...new Set(buys.map((b) => b.order_no).filter(Boolean))];
  const buyVenues = [...new Set(buys.map((b) => b.venue))].sort((a, b) => a.localeCompare(b, "ru"));
  const orders = !buys.length ? "" : `<h2 id="orders">Закупки с визитов</h2>` +
    `<div id="bfind" hidden><select id="bv"><option value="">Все заведения</option>${buyVenues.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select> ` +
    `<select id="bo"><option value="">Все сделки</option>${deals.map((n) => `<option value="${esc(n)}">№ ${esc(n)}</option>`).join("")}</select></div>` +
    bm.map((m) => {
      let run = 0;
      const body = buys.filter((b) => b.order_date.slice(0, 7) === m).map((b) => { run += gain(b) || 0;
        return `<tr data-v="${esc(b.venue)}" data-o="${esc(b.order_no || "")}" data-g="${gain(b) || 0}"><td>${esc(ruDate(b.order_date))}</td><td>${b.order_no ? "№ " + esc(b.order_no) : "—"}</td>` +
          `<td>${esc(b.venue)}</td><td>${esc(b.brand)}</td><td>${fmt(b.order_kg)}</td><td>${fmt(b.base_kg)}</td><td>${fmt(gain(b))}</td><td class="run">${fmt(run)}</td></tr>`; }).join("");
      return `<div class="bm"><p><b>${esc(ruMonth(m))}: накопленный прирост <span class="tot">${fmt(run)}</span> кг</b></p><div style="overflow:auto"><table><tr><th>Дата заказа</th><th>Сделка</th>` +
        `<th>Точка</th><th>Бренд</th><th>Заказ, кг</th><th>База, кг</th><th>В зачёт, кг</th><th>Накопленно, кг</th></tr>${body}</table></div></div>`;
    }).join("");

  // лента визитов: от последних к ранним
  const feedList = [...all].sort((a, b) => (a.date + a.id > b.date + b.id ? -1 : 1));
  const months = [...new Set(all.map((v) => v.date.slice(0, 7)))].sort().reverse();
  const venueCount = new Map();
  for (const v of all) venueCount.set(v.venue, (venueCount.get(v.venue) || 0) + 1);
  const venueNames = [...venueCount.keys()].sort((a, b) => a.localeCompare(b, "ru"));
  let lastDay = "";
  const feed = feedList.map((v) => {
    const head = v.date !== lastDay ? `<h3 class="d" data-d="${v.date}">${esc(ruDateLong(v.date))}</h3>` : "";
    lastDay = v.date;
    return head + `<article id="${esc(v.id)}" data-d="${v.date}" data-v="${esc(v.venue)}">` +
      `<p><b>${esc(v.venue)}</b>${fresh.has(v.id) ? " <mark>новое</mark>" : ""}<br><small>${esc([v.id, v.date_label || ruDate(v.date), v.contact].filter(Boolean).join(" · "))}` +
      `${v.guest ? " · контакт с гостями" : ""}</small></p><p>${esc(v.text)}</p>` +
      (v.shelf ? `<p><small><b>Полка:</b> ${esc(v.shelf)}</small></p>` : "") + `</article>`;
  }).join("");
  // поиск и фильтры работают там, где выполняются скрипты; без них отчёт читается как обычно
  const finder = `<div id="find" hidden><input id="q" type="search" placeholder="Поиск: заведение, имя, вкус, бренд" autocomplete="off"> ` +
    `<select id="ven"><option value="">Все заведения</option>${venueNames.map((n) => `<option value="${esc(n)}">${esc(n)} (${venueCount.get(n)})</option>`).join("")}</select> ` +
    `<select id="per"><option value="">Всё время</option><optgroup label="Дни: саммари сверху сменится">` +
    keys.map((k) => `<option value="d:${k}:${dayFrom(k)}">${esc(dayName(k))} (${dayCount(k)})</option>`).join("") + `</optgroup><optgroup label="Месяцы">` +
    months.map((m) => `<option value="m:${m}">${esc(ruMonth(m))}</option>`).join("") + `</optgroup></select> <small id="cnt"></small></div>`;
  const script = `<script>(function(){var q=document.getElementById("q"),p=document.getElementById("per"),w=document.getElementById("ven"),c=document.getElementById("cnt");if(!q)return;` +
    `document.getElementById("find").hidden=false;var arts=[].slice.call(document.querySelectorAll("#feed article")),hs=[].slice.call(document.querySelectorAll("#feed h3.d")),` +
    `ds=[].slice.call(document.querySelectorAll("#days .day")),past=document.getElementById("past");` +
    `function norm(t){return t.toLowerCase().replace(/ё/g,"е")}` +
    `function showDay(k){ds.forEach(function(e,i){if(!k){e.style.display="";if(e.tagName==="DETAILS")e.open=false}else{var on=e.getAttribute("data-day")===k;e.style.display=on?"":"none";if(on&&e.tagName==="DETAILS")e.open=true}});` +
    `if(past)past.style.display=k?"none":""}` +
    `function run(){var t=norm(q.value.trim()),pv=p.value.split(":"),vv=w.value,n=0,seen={};arts.forEach(function(a){var d=a.getAttribute("data-d");` +
    `var okp=!pv[0]||(pv[0]==="m"?d.slice(0,7)===pv[1]:(d<=pv[1]&&d>(pv[2]||"")));` +
    `var ok=okp&&(!vv||a.getAttribute("data-v")===vv)&&(!t||norm(a.textContent).indexOf(t)>=0);a.style.display=ok?"":"none";if(ok){n++;seen[d]=1}});` +
    `hs.forEach(function(h){h.style.display=seen[h.getAttribute("data-d")]?"":"none"});c.textContent=(t||pv[0]||vv)?"Найдено проходок: "+n:"";showDay(pv[0]==="d"?pv[1]:"")}` +
    `q.oninput=run;p.onchange=run;w.onchange=run;` +
    `var bv=document.getElementById("bv"),bo=document.getElementById("bo");if(bv){document.getElementById("bfind").hidden=false;` +
    `var f=function(x){return String(Math.round(x*1000)/1000).replace(".",",")};` +
    `var brun=function(){[].slice.call(document.querySelectorAll(".bm")).forEach(function(b){var r=0,any=false;[].slice.call(b.querySelectorAll("tr[data-v]")).forEach(function(tr){` +
    `var ok=(!bv.value||tr.getAttribute("data-v")===bv.value)&&(!bo.value||tr.getAttribute("data-o")===bo.value);tr.style.display=ok?"":"none";` +
    `if(ok){any=true;r+=parseFloat(tr.getAttribute("data-g"))||0;tr.querySelector(".run").textContent=f(r)}});b.querySelector(".tot").textContent=f(r);b.style.display=any?"":"none"})};` +
    `bv.onchange=brun;bo.onchange=brun}})();</script>`;

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(name)} · полевой отчёт</title><style>*{box-sizing:border-box}body{margin:auto;max-width:920px;padding:4vw;background:#faf8f3;color:#243833;font:17px/1.6 system-ui}h1,h2,h3{line-height:1.15}h1{font: bold clamp(38px,6vw,67px)/1.05 Georgia;margin:.35em 0}h2{border-top:2px solid #276554;padding-top:22px;margin-top:45px}h3{margin-bottom:5px}p{margin:.5em 0 1em}small{color:#536a62}a{color:#186247}nav a{display:inline-block;margin:5px 16px 5px 0}article{padding:10px 0;border-bottom:1px solid #d5dad3;scroll-margin-top:80px}aside{background:#e2eee6;padding:20px;border-radius:6px}li{margin:10px 0}table{border-collapse:collapse}th,td{padding:8px;text-align:left;border-bottom:1px solid #d5dad3}details{border-bottom:1px solid #d5dad3;padding:12px 0}summary{cursor:pointer;font-weight:600}details aside{margin-top:14px}mark{background:#f3e3a3;padding:0 5px;border-radius:3px;font-weight:400}h3.d{margin-top:34px;color:#276554}#find{position:sticky;top:0;background:#faf8f3;padding:10px 0;border-bottom:1px solid #d5dad3;z-index:2}#find input,#find select,#bfind select{font:inherit;padding:8px 10px;border:1px solid #b9c4bd;border-radius:6px;background:#fff;max-width:100%;margin:3px 0}#find input{width:300px}#bfind{margin:10px 0}td,th{white-space:nowrap}section.day h2{margin-top:30px}</style></head><body>` +
    `<header><small>Вектор Сигма · Армения · ${esc(ruDateLong(now.day))}</small><h1>${esc(env.REPORT_TITLE || "Проходки амбассадора")}</h1>` +
    `<p>${esc(cur ? days[cur].subtitle || "" : "")}</p></header>` +
    `<nav><a href="#summary">Итог дня</a>${keys.length > 1 ? `<a href="#past">Прошлые дни (${keys.length - 1})</a>` : ""}` +
    `${buys.length ? `<a href="#orders">Закупки</a>` : ""}<a href="#visits">Лента визитов (${all.length})</a></nav>` +
    summary + orders +
    `<h2 id="visits">Лента визитов</h2><p><small>От последних к ранним. Всего: ${countLabel(all)}, заведений ${venueCount.size}.</small></p>${finder}` +
    `<p><small>Выбор дня в поле «Всё время» показывает сверху саммари и задачи этого дня. По заведению и по поиску саммари не пересчитывается: его пишет ИИ при сборке отчёта.</small></p>` +
    `<div id="feed">${feed}</div><p><a href="#summary">Наверх</a></p>` +
    `<p><small>Источники: голосовые и текстовые отчёты амбассадора в боте${all.some((v) => !v.created_day) ? ", проходки до AM26-020 — из отчёта от 7 декабря 2026" : ""}. Обновлено ${esc(ruDate(now.day))} в ${esc(now.time)} по Еревану.</small></p>${script}</body></html>`;
}

// ---------- OpenAI ----------

async function askModel(env, instructions, input, name, schema, effort) {
  if (env.EXTRA_PROMPT) instructions += "\n\nДополнительно:\n" + env.EXTRA_PROMPT;
  const body = {
    model: env.OPENAI_MODEL || DEFAULT_OPENAI_MODEL,
    instructions, input, store: false,
    text: { format: { type: "json_schema", name, schema, strict: true } },
    reasoning: { effort },
  };
  let { res, data } = await openai(env, body);
  if (res.status === 400) { // модель без настройки рассуждений
    delete body.reasoning;
    ({ res, data } = await openai(env, body));
  }
  if (!res.ok) throw new Error("OpenAI " + res.status + ": " + ((data.error && data.error.message) || "ошибка"));
  const text = outputText(data);
  if (!text) throw new Error("OpenAI вернул пустой ответ");
  try { return JSON.parse(text); } catch (e) { throw new Error("OpenAI вернул не JSON"); }
}

async function openai(env, body) {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.OPENAI_KEY },
    body: JSON.stringify(body),
  });
  return { res, data: await res.json().catch(() => ({})) };
}

function outputText(data) {
  if (typeof data.output_text === "string" && data.output_text.trim()) return data.output_text.trim();
  const chunks = [];
  for (const item of data.output || []) {
    if (item.type !== "message") continue;
    for (const c of item.content || []) if (c.type === "output_text" && c.text) chunks.push(c.text);
  }
  return chunks.join("\n").trim();
}

// ---------- Расшифровка: Whisper на Workers AI ----------

async function transcribe(env, fileId, names) {
  const info = await tg(env, "getFile", { file_id: fileId });
  if (!info.ok || !info.result.file_path) throw new Error("Telegram не отдал файл");
  const res = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${info.result.file_path}`);
  if (!res.ok) throw new Error("не скачался файл из Telegram (" + res.status + ")");
  const bytes = new Uint8Array(await res.arrayBuffer());
  const input = { audio: toBase64(bytes), language: "ru", vad_filter: true };
  const hint = [names, env.WHISPER_HINT || env.BRANDS].filter(Boolean).join(", ").slice(0, 700);
  if (hint) input.initial_prompt = hint;
  const out = await env.AI.run(WHISPER_MODEL, input);
  return String((out && out.text) || "").trim();
}

function fromBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toBase64(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

// ---------- База (D1) ----------

let dbReady = false;
async function initDb(env) {
  if (dbReady) return;
  if (!env.DB) throw new Error("нет привязки базы DB");
  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS visits (uid TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (uid, id))"),
    env.DB.prepare("DELETE FROM seen WHERE ts < ?").bind(Date.now() - 3 * 86400000),
  ]);
  dbReady = true;
}

async function kvGet(env, k) {
  const row = await env.DB.prepare("SELECT v FROM kv WHERE k = ?").bind(k).first();
  return row ? row.v : null;
}
async function kvPut(env, k, v) {
  await env.DB.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(k, v).run();
}
async function kvDel(env, k) { await env.DB.prepare("DELETE FROM kv WHERE k = ?").bind(k).run(); }
async function getState(env, uid) {
  const raw = await kvGet(env, "state:" + uid);
  return raw ? JSON.parse(raw) : { open: false, day: "", askedClose: "", needReport: false, tries: 0, focus: [], lastBot: "" };
}
async function putState(env, uid, state) { await kvPut(env, "state:" + uid, JSON.stringify(state)); }

async function loadVisits(env, uid) {
  const rows = await env.DB.prepare("SELECT data FROM visits WHERE uid = ? ORDER BY id").bind(uid).all();
  return (rows.results || []).map((r) => JSON.parse(r.data)).filter((v) => !v.deleted);
}
async function saveVisit(env, uid, v) {
  await env.DB.prepare("INSERT INTO visits (uid, id, data) VALUES (?, ?, ?) ON CONFLICT(uid, id) DO UPDATE SET data = excluded.data")
    .bind(uid, v.id, JSON.stringify(v)).run();
}
async function nextId(env, uid) {
  const row = await env.DB.prepare(
    "INSERT INTO kv (k, v) VALUES (?, '1') ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1 RETURNING v")
    .bind("seq:" + uid).first();
  return ID_PREFIX + String(row.v).padStart(3, "0");
}
function notesList(v) {
  const notes = (v.notes || []).map((n) => `- ${n.at.slice(11)}: ${n.text}`);
  if (!notes.length && v.text) notes.push("- " + v.text);
  return notes.join("\n");
}
function visitNotes(v) {
  const notes = (v.notes || []).map((n) => n.text);
  if (!notes.length && v.text) notes.push(v.text);
  return notes.join(" / ");
}

// Амбассадору из AMBASSADOR_ID история загружается сама, один раз, если его база пуста
let seedChecked = false;
async function autoSeed(env) {
  const uid = String(env.AMBASSADOR_ID || "").trim();
  if (seedChecked || !uid) return;
  seedChecked = true;
  if (await kvGet(env, "seeded:" + uid)) return;
  const had = await env.DB.prepare("SELECT count(*) AS c FROM visits WHERE uid = ?").bind(uid).first();
  if (!had.c) await seed(env, uid);
  await kvPut(env, "seeded:" + uid, "1");
}

// Загрузка проходок из прежнего отчёта человеку с номером id (только если у него ещё пусто)
async function seed(env, uid) {
  await initDb(env);
  if (!uid || !ids(env.ALLOWED_IDS).includes(uid)) return { ok: false, error: "укажите id из ALLOWED_IDS: /seed?key=…&id=номер" };
  // удалённые проходки не мешают: строки с теми же номерами будут заменены
  if ((await loadVisits(env, uid)).length) return { ok: false, error: "у этого номера есть действующие проходки; сначала удалите их через администратора" };
  let max = 0;
  for (const s of SEED_VISITS) {
    await saveVisit(env, uid, { ...s, notes: [], asked: [], created_day: "", dirty: 0 });
    max = Math.max(max, Number(s.id.slice(ID_PREFIX.length)) || 0);
  }
  await kvPut(env, "seq:" + uid, String(max));
  // закупка с визитов из того же отчёта: заказ Art Lounge № 69671443 от 30.11.2026
  if (!(await kvGet(env, "buys:" + uid))) {
    await kvPut(env, "buys:" + uid, JSON.stringify([
      { venue: "Art Lounge Bar", order_date: "2026-11-30", order_no: "69671443", brand: "DEUS", order_kg: 1.25, base_kg: 1.033, order_amd: 32500, base_amd: 27066.67 },
      { venue: "Art Lounge Bar", order_date: "2026-11-30", order_no: "69671443", brand: "Satyr", order_kg: 0.8, base_kg: 0.4, order_amd: 42000, base_amd: 21100 },
    ]));
  }
  if (!(await kvGet(env, "closed:" + uid))) await kvPut(env, "closed:" + uid, JSON.stringify(SEED_CLOSED));
  const st = await getState(env, uid);
  st.stale = true;
  await putState(env, uid, st);
  return { ok: true, loaded: SEED_VISITS.length, next: ID_PREFIX + String(max + 1).padStart(3, "0") };
}

// ---------- Telegram ----------

async function tg(env, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) console.error("telegram", method, data.description || res.status);
  return data;
}

async function send(env, chatId, text, replyTo) {
  let last = null;
  const parts = splitText(String(text || "").trim() || "(пусто)", TG_LIMIT);
  for (let i = 0; i < parts.length; i++) {
    const body = { chat_id: chatId, text: parts[i] };
    if (replyTo && i === 0) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
    const data = await tg(env, "sendMessage", body);
    if (data.ok) last = data.result;
  }
  return last;
}

async function sendTranscript(env, chatId, transcript) {
  const max = 3500;
  const cut = transcript.length > max ? transcript.slice(0, max) + "…" : transcript;
  await tg(env, "sendMessage", {
    chat_id: chatId, parse_mode: "HTML",
    text: "Расшифровка:\n<blockquote expandable>" + esc(cut) + "</blockquote>",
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

async function setup(url, env) {
  const hook = await tg(env, "setWebhook", {
    url: url.origin + "/webhook", secret_token: env.WEBHOOK_SECRET,
    allowed_updates: ["message"], drop_pending_updates: true,
    max_connections: 1, // сообщения обрабатываются по одному, по порядку
  });
  const commands = await tg(env, "setMyCommands", {
    commands: [
      { command: "start", description: "Как пользоваться" },
      { command: "report", description: "Собрать отчёт сейчас" },
      { command: "id", description: "Мой номер" },
    ],
  });
  return { version: CODE_VERSION, webhook: hook, commands: commands.ok === true };
}

// ---------- Служебное ----------

function localNow() {
  const d = new Date(Date.now() + TZ_HOURS * 3600000);
  const iso = d.toISOString();
  return {
    day: iso.slice(0, 10), time: iso.slice(11, 16), hour: d.getUTCHours(),
    weekday: ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"][d.getUTCDay()],
  };
}
function prevDay(day) {
  return new Date(Date.parse(day + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
}
function validDay(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || "") ? s : ""; }
function ruDate(day) { return day ? day.slice(8) + "." + day.slice(5, 7) + "." + day.slice(0, 4) : ""; }
function ruDateLong(day) {
  const m = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  return Number(day.slice(8)) + " " + m[Number(day.slice(5, 7)) - 1] + " " + day.slice(0, 4);
}
// «7 внешних проходок + 1 контакт с гостями»: контакты с гостями в проходки не считаются
function countLabel(list) {
  const guests = list.filter((v) => v.guest).length;
  return `внешних проходок ${list.length - guests}` + (guests ? `, контактов с гостями ${guests}` : "");
}
// С чьими данными работают администраторы: AMBASSADOR_ID, а если он пуст —
// единственный человек из ALLOWED_IDS, который не администратор
function ambassadorId(env) {
  const set = String(env.AMBASSADOR_ID || "").trim();
  if (set) return set;
  const admins = ids(env.ADMIN_IDS);
  const rest = ids(env.ALLOWED_IDS).filter((x) => !admins.includes(x));
  return rest.length === 1 ? rest[0] : "";
}
function ruMonth(month) {
  const m = ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"];
  return m[Number(month.slice(5, 7)) - 1] + " " + month.slice(0, 4);
}
function reportBrands(env) { return String(env.REPORT_BRANDS || "").split(",").map((b) => b.trim()).filter(Boolean); }
function round3(n) { return Math.round(n * 1000) / 1000; }
function ids(value) { return String(value || "").split(/[\s,;]+/).filter(Boolean); }
function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function shortError(err) { return String((err && err.message) || err).slice(0, 300); }
function json(obj) {
  return new Response(JSON.stringify(obj, null, 2), { headers: { "content-type": "application/json; charset=utf-8" } });
}
