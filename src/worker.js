// Бот амбассадора Vektor Sigma
// Голосовое или текст -> черновик -> после «да» проходка в базе -> HTML-отчёт для владельцев
// (календарь, итоги дня и недели) и таблицы xlsx для брендов, каждая выгрузка отдельной кнопкой
// Telegram -> воркер Cloudflare -> Whisper (Workers AI) -> OpenAI; данные в D1

import { SEED_VISITS, SEED_CLOSED } from "./seed.js";

const CODE_VERSION = "4.6 · 31";

// Номера, чьи данные удаляются из базы целиком (участник теста, убран по просьбе владельца 08.12.2026)
const PURGE_IDS = ["7317844900"];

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
- date: дата проходки ГГГГ-ММ-ДД. Он часто отчитывается не в тот же день: «вчера», «позавчера», «в пятницу» —
  посчитай дату от сегодняшней. Если сказал «сегодня» или рассказывает по горячим следам, ставь сегодняшнюю.
  Если из рассказа непонятно, когда это было (нет ни «сегодня», ни «вчера», ни дня недели, а сейчас утро
  или ночь, либо он перечисляет много заведений без слова о дне), поставь сегодняшнюю и добавь в ask один
  короткий вопрос с n: 1 — «Это было сегодня или в другой день?». Один раз на сообщение, не на каждую проходку.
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
в kpi, purchases, sheet_edits, close_month, reopen_month), становится черновиком: бот покажет человеку твой reply и
попросит подтвердить. Запись, правка и удаление выполняются только после его «да».
draft_action:
- "new": есть что записать, изменить или удалить. Верни ПОЛНЫЙ черновик. Если черновик уже ждёт
  подтверждения, а человек его поправил, ответил на твои вопросы или добавил ещё что-то, верни весь
  черновик заново с учётом сказанного: пункты, которые остаются, тоже повтори; note каждой проходки —
  полный текст новых фактов по ней с учётом уточнений. Для проходки, которой ещё нет в базе, id пустой.
- "confirm": черновик есть, и человек подтвердил его («да», «всё так», «верно», «записывай», «удаляй»).
  visits, kpi, purchases и sheet_edits оставь пустыми.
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
kpi, purchases и sheet_edits заполняет только администратор; для амбассадора они всегда пустые,
а close_month и reopen_month — пустые строки.`;
}

function reportPrompt(env) {
  const name = env.AMBASSADOR_NAME || "Глеб";
  return `Ты готовишь внутренний отчёт компании Вектор Сигма (дистрибьютор кальянного табака, Армения) о работе
амбассадора (${name}): он ходит по кальянным и продвигает бренды менеджменту заведений. Отчёт читает владелец
бизнеса. Ему нужно за минуту понять, что произошло: самое главное, ёмко, без воды и общих слов.

На входе одна неделя: все её проходки, список дней, по которым нужно саммари, и история тех же заведений
до этой недели (только как контекст, чтобы видеть, что изменилось).

Верни JSON:
- days: по одному элементу на каждый день из строки «Дни, по которым нужно саммари» (если там «нет», пустой список):
  date (ГГГГ-ММ-ДД); headline — главный итог дня одной фразой, до 15 слов; points — 3–5 коротких пунктов:
  что конкретно произошло и где (заведение, человек, бренд, вкус), что сдвинулось к заказу, что мешает.
  Один пункт — одна мысль, до 25 слов.
- week: обобщённый итог всей недели: headline — одна фраза; points — 3–6 пунктов верхнего уровня: сколько
  проходок и заведений, где есть движение к заказу по каждому бренду, какие препятствия повторяются, какие
  заведения ближе всего к заказу. Не пересказывай дни по очереди, обобщай.
- visits: для каждой проходки с пометкой ПЕРЕПИСАТЬ верни id и text: один связный абзац по всем её заметкам.
  Сохрани все факты, имена, вкусы, цифры и договорённости, убери повторы. Не начинай абзац с даты, названия
  заведения и слов «Глеб зашёл/посетил»: они стоят в заголовке карточки. Для остальных ничего не возвращай.

Правила: только факты из проходок, ничего не додумывай. Контакты с гостями на смене считай отдельно от проходок
и упоминай, только если они были. Поручений и советов не давай: только что произошло и что из этого следует.
Если данные противоречат друг другу или дата неточная, напиши «требует сверки». Деловой русский язык,
короткие предложения, без разметки.`;
}

const ADMIN_PROMPT = `

СЕЙЧАС ПИШЕТ АДМИНИСТРАТОР (руководитель), а не амбассадор. Обращайся на «вы». Он говорит в свободной форме.
- Он может править и удалять ЛЮБЫЕ проходки, в том числе старые: ограничение «только в день записи»
  на него не действует. Режимы те же: "add", "rewrite" (в note весь исправленный текст проходки), "delete".
- Уточняющие вопросы из списка ему не задавай (ask пустой). close_day всегда false.
- План месяца (kpi). «В декабре нужно посетить 35 заведений» — это plan_visits: план проходок общий, поэтому
  верни по строке на каждый бренд отчётов с одним и тем же числом. «По DEUS нужно получить 17,5 кг с
  амбассадорских продаж» — plan_kg для этого бренда. Ещё бывают: plan_reports (план недельных отчётов),
  fact_reports (сдано недельных отчётов), fact_visits (сколько проходок засчитать вместо подсчёта по базе),
  share_rub (доля бренда в выплате, ₽). month — ГГГГ-ММ; если месяц не назван, текущий. Чего он не назвал,
  ставь null: прежнее значение сохранится.
- Сделки амбассадора (purchases). «Была сделка, где Глеб амбассадор, DEUS на 3 кг» — верни строку:
  action "set", ref "" (новая сделка), brand, gain_kg (сколько килограммов идёт в зачёт амбассадору),
  order_date (ГГГГ-ММ-ДД; если не назвал, сегодня), venue (заведение, если назвал, как в списке известных;
  иначе пусто), order_no (номер заказа, если назвал; иначе пусто). Если он даёт расчёт «в заказе X кг,
  среднемесячная база Y кг», положи их в order_kg и base_kg, а gain_kg оставь null: в зачёт пойдёт разница.
  Суммы в драмах — order_amd и base_amd, если названы. Граммы переводи в килограммы. Чего нет, ставь null.
  Если бренд не назван и из слов не ясен, сделку не возвращай, а спроси в reply, какой бренд.
  Чтобы поправить уже записанную сделку, верни её с ref — её номером из списка «Сделки сейчас» (С1, С2…)
  и только изменившимися полями. Чтобы убрать, верни action "delete" и ref.
- Закрытие месяца. Если он просит закрыть месяц («закрой декабрь», «подведи итоги ноября»), верни
  close_month в виде ГГГГ-ММ. Если просит снова открыть закрытый месяц, верни reopen_month.
  В остальных случаях оба поля — пустые строки.
- Периоды он часто называет не месяцем, а границами листа: «итоги за 15.11.2026–01.12.2026», «ноябрь–декабрь»,
  «период с 15 ноября» — это month 2026-11; «01.12.2026–01.01.2027», «декабрь–январь» — это 2026-12. Период
  всегда равен месяцу, в котором он начинается. «Ноябрь–декабрь» — это ОДИН период (ноябрь), а не два месяца.
- «Поставь план такой же, как на (другой период)» — возьми числа того периода из «KPI сейчас» и верни их в kpi
  для нужного месяца по каждому бренду: plan_kg (у каждого бренда свой), plan_visits, plan_reports. Если он
  назвал только один показатель («план по килограммам такой же»), переноси только его. В reply назови числа.
- Закрытые периоды. Их листы в отчётах брендов зафиксированы, но администратор может менять их ЧЕРЕЗ ТЕБЯ.
  Никогда не отвечай, что это нельзя сделать или что нужно менять шаблон. Верх каждого закрытого листа дан
  ниже в «Закрытые листы».
  * План и факт закрытого периода меняются так же, как у открытого: через kpi. Строки показателей в листе
    обновятся сами при следующей выгрузке. Если в «KPI сейчас» уже стоят нужные числа, а в листе старые,
    ничего возвращать не надо: скажи, что в листе они появятся при следующей выгрузке.
  * Любой текст в закрытом листе (название показателя, заголовок, комментарий, подпись) меняется через
    sheet_edits: month — период, brand — бренд листа (если просит «в DEUS и Satyr» или не называет бренд,
    верни по строке на каждый бренд), find — заменяемый текст так, как он написан в листе (достаточно
    заметной части ячейки, без хвоста «, кг»), replace — новый текст на это место. «Замени Прирост заказов
    на Заказы с продаж амбассадора» — find "Прирост заказов", replace "Заказы с продаж амбассадора".
  Если sheet_edits не нужны, верни пустой список.
- Для администратора действует то же подтверждение: в reply перечисли, что именно будет записано, изменено
  или удалено (номера проходок, заведения, даты, цифры плана и сделок, какой текст в каком листе на какой заменится), чтобы он мог сверить перед «да».`;

const INTAKE_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["reply", "draft_action", "close_day", "close_month", "reopen_month", "visits", "kpi", "purchases", "sheet_edits"],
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
    sheet_edits: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["month", "brand", "find", "replace"],
        properties: { month: { type: "string" }, brand: { type: "string" }, find: { type: "string" }, replace: { type: "string" } },
      },
    },
    purchases: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["action", "ref", "venue", "order_date", "order_no", "brand", "gain_kg", "order_kg", "base_kg", "order_amd", "base_amd"],
        properties: {
          action: { type: "string", enum: ["set", "delete"] }, ref: { type: "string" },
          venue: { type: "string" }, order_date: { type: "string" }, order_no: { type: "string" }, brand: { type: "string" },
          gain_kg: { type: ["number", "null"] }, order_kg: { type: ["number", "null"] }, base_kg: { type: ["number", "null"] },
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

const SUMMARY_ITEM = {
  type: "object", additionalProperties: false, required: ["headline", "points"],
  properties: { headline: { type: "string" }, points: { type: "array", items: { type: "string" } } },
};
const REPORT_SCHEMA = {
  type: "object", additionalProperties: false,
  required: ["days", "week", "visits"],
  properties: {
    days: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["date", "headline", "points"],
        properties: { date: { type: "string" }, headline: { type: "string" }, points: { type: "array", items: { type: "string" } } },
      },
    },
    week: SUMMARY_ITEM,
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
      if (["/webhook", "/app/report", "/check"].includes(url.pathname)) env = await withCfg(env);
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
      // отчёт внутри Telegram: страница-оболочка и сам отчёт, который отдаётся только своим
      if (url.pathname === "/app" && request.method === "GET") {
        return new Response(APP_SHELL, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      if (url.pathname === "/app/report" && request.method === "POST") {
        const page = await appReport(env, await request.text());
        return new Response(page.body, { status: page.status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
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
      env = await withCfg(env);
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
  await logMsg(env, msg.from.id, msg.chat.id, "in", msgKind(msg), msg.text || msg.caption || "");

  const chatId = msg.chat.id;
  const uid = String(msg.from.id);
  const text = (msg.text || "").trim();

  if (text === "/id") return void await send(env, chatId, "Ваш номер: " + uid);
  await autoSeed(env);
  const admin = ids(env.ADMIN_IDS).includes(uid);
  if (!admin && !ids(env.ALLOWED_IDS).includes(uid)) {
    return void await send(env, chatId, "Доступа к боту нет. Ваш номер: " + uid, 0, { remove_keyboard: true });
  }
  // обратная связь: отзыв не запрос боту, поэтому разбирается раньше всего остального и без ИИ
  try {
    await noteUser(env, msg);
    if (await feedbackFlow(env, msg, uid, chatId)) return;
  } catch (err) {
    console.error("feedback error", err && err.stack ? err.stack : err);
  }
  // одна общая база: и администраторы, и все из ALLOWED_IDS работают с данными амбассадора
  const target = ambassadorId(env) || uid;
  const brands = reportBrands(env);

  if (text === "/check" || text === "/version") {
    return void await send(env, chatId, "Версия бота: " + CODE_VERSION + ".", msg.message_id, keyboard(env, admin, false));
  }
  if (admin && (text === "/start" || text === "/help")) {
    return void await send(env, chatId,
      "Вы администратор и работаете с проходками амбассадора. Всё пишется или наговаривается обычными словами; перед любым изменением я покажу, как понял, и дождусь «да».\n\n" +
      "Что можно сказать:\n" +
      "— план месяца: «в декабре нужно посетить 35 заведений», «по DEUS в декабре 17,5 кг с амбассадорских продаж, по Satyr 18,3»;\n" +
      "— сделку амбассадора: «новая сделка, DEUS, 3 кг, Cali, заказ № 123»; можно без заведения и номера;\n" +
      "— правку любой проходки: «в Cali 3 декабря говорил не с Мосо, а с Нареком», «удали проходку в Ghost от 22 ноября»;\n" +
      "— закрытие месяца: «закрой декабрь».\n\n" +
      "Отчёты выгружаются кнопками внизу: HTML-отчёт и таблица по каждому бренду отдельно. Файл приходит только тому, кто нажал." +
      (String(env.APP_URL || "").trim() ? " Кнопка «Открыть отчёт» показывает отчёт прямо в Telegram, всегда со свежими данными." : "") +
      "\n\n" + FB_HELP,
      0, keyboard(env, true, false));
  }
  if (text === "/start" || text === "/help") {
    return void await send(env, chatId,
      "Наговори или напиши, как прошла проходка: где был, с кем говорил, что показал, чем закончилось. Можно сразу про несколько заведений.\n\n" +
      "Я покажу, как понял, и спрошу, чего не хватило. Запишу только после твоего «да».\n\n" +
      "Если рассказываешь не в тот же день, скажи, когда это было: «вчера», «в пятницу».\n\n" +
      "Вспомнил детали старой встречи — скажи, когда и с кем она была и что добавить.\n\n" +
      "Когда проходки на сегодня закончены, нажми кнопку внизу.\n\n" + FB_HELP,
      0, keyboard(env, false, false));
  }

  // выгрузка отчётов: каждый файл отдельно и только тому, кто попросил
  const brandAsked = brands.find((b) => text === brandBtn(b) || text.toLowerCase() === "/" + b.toLowerCase());
  const kind = text === BTN.html || text === "/html" ? "html" : text === BTN.all || text === "/report" ? "all" : brandAsked ? "brand:" + brandAsked : "";
  if (kind) {
    const state = await getState(env, target);
    state.requests = [...(state.requests || []).filter((r) => !(r.by === uid && r.kind === kind)), { by: uid, kind }];
    state.needReport = true; state.tries = 0;
    await putState(env, target, state);
    const what = kind === "html" ? "HTML-отчёт" : kind === "all" ? "HTML-отчёт и таблицы брендов" : "таблицу " + brandAsked;
    return void await send(env, chatId, `Собираю ${what}. Пришлю сюда через минуту-две.`);
  }
  if (text === "/reset") return void await send(env, chatId, "Команда отключена: база общая. Удалить проходки можно словами, я переспрошу перед удалением.");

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
    const res = await intake(env, target, report, admin, admin && target !== uid, uid);
    await send(env, chatId, res.answer, msg.message_id, keyboard(env, admin, res.pending));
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

// ---------- Обратная связь (единый порядок для всех ботов: заметка проекта «obratnaya-svyaz-botov») ----------
// Отзывы и список пользователей лежат в базе бота (таблицы feedback и users) с теми же столбцами,
// что листы «Отзывы» и «Пользователи» у ботов с Google-таблицей.
const FB_HELP = "Пожелание или замечание по боту: /feedback и текст — передам разработчику.";
const FB_ASK = "Напишите пожелание или замечание ответом на это сообщение или просто следующим сообщением — передам разработчику.";
const FB_PREFIX = /^(?:отзыв|фидбек|пожелание|обратная связь)\s*:\s*/i;
const FB_WAIT_MS = 10 * 60000, FB_USER_MS = 6 * 3600000, FB_ASK_GAP_MS = 2 * 60000;

function fbName(from) { return [from.first_name, from.last_name].filter(Boolean).join(" ").trim() || "без имени"; }
function fbWhen() { const n = localNow(); return ruDate(n.day) + " " + n.time; }
async function devId(env) { return String(env.DEV_ID || "").trim() || (await kvGet(env, "dev")) || ""; }
async function botMe(env) {
  let me = JSON.parse((await kvGet(env, "botme")) || "null");
  if (!me) {
    const data = await tg(env, "getMe", {});
    if (data.ok) { me = { name: data.result.first_name || "", username: data.result.username || "" }; await kvPut(env, "botme", JSON.stringify(me)); }
  }
  me = me || { name: "Амбассадор // Vektor Sigma", username: "" };
  return me.name + (me.username ? ` (@${me.username})` : "");
}
// сообщение с выделением; если Telegram не принял разметку, уходит простым текстом
async function sendHtml(env, chatId, html, replyTo) {
  const body = { chat_id: chatId, text: html.slice(0, TG_LIMIT), parse_mode: "HTML", link_preview_options: { is_disabled: true } };
  if (replyTo) body.reply_parameters = { message_id: replyTo, allow_sending_without_reply: true };
  let data = await tg(env, "sendMessage", body);
  if (!data.ok && /parse|entit/i.test(data.description || "")) {
    data = await tg(env, "sendMessage", { ...body, parse_mode: undefined, text: html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").slice(0, TG_LIMIT) });
  }
  return data.ok ? data.result : null;
}

// Список пользователей: ID | Имя | Username | Личка | Первый раз | Последний раз. Обновляется не чаще раза в шесть часов.
async function noteUser(env, msg) {
  const id = String(msg.from.id), now = Date.now();
  const row = await env.DB.prepare("SELECT ts FROM users WHERE id = ?").bind(id).first();
  if (row && now - row.ts < FB_USER_MS) return;
  const when = fbWhen(), name = fbName(msg.from), username = msg.from.username ? "@" + msg.from.username : "";
  if (row) await env.DB.prepare("UPDATE users SET name = ?, username = ?, private = 'да', last = ?, ts = ? WHERE id = ?").bind(name, username, when, now, id).run();
  else await env.DB.prepare("INSERT INTO users (id, name, username, private, first, last, ts) VALUES (?, ?, ?, 'да', ?, ?, ?)").bind(id, name, username, when, when, now).run();
}

// Возвращает true, если сообщение было про обратную связь и уже обработано.
async function feedbackFlow(env, msg, uid, chatId) {
  const raw = (msg.text || msg.caption || "").trim();
  const cmd = /^\/([a-z_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(raw);
  const name = cmd ? cmd[1].toLowerCase() : "", arg = cmd ? (cmd[2] || "").trim() : "";
  const isButton = Object.values(BTN).includes(raw) || reportBrands(env).some((b) => raw === brandBtn(b));
  const media = msg.photo ? "[картинка]" : msg.voice || msg.audio || msg.video_note ? "[голосовое]" : msg.video || msg.animation ? "[видео]" :
    msg.document ? "[файл]" : msg.sticker ? "[стикер]" : "";

  // ожидание отзыва после /feedback без текста: другая команда или кнопка его снимает
  const waitKey = "fbwait:" + uid;
  const wait = JSON.parse((await kvGet(env, waitKey)) || "null");
  const waiting = !!wait && Date.now() - wait.ts < FB_WAIT_MS;
  if (wait && (cmd || isButton || !waiting)) await kvDel(env, waitKey);

  const dev = await devId(env);
  const devCommands = "Команды разработчика:\n/askfeedback [текст] — разослать всем просьбу оставить отзыв\n/feedbacks — последние 10 отзывов";
  if (name === "dev") {
    if (!dev) {
      await kvPut(env, "dev", uid);
      return await send(env, chatId, "Записал вас разработчиком этого бота. Отзывы пользователей будут приходить сюда.\n\n" + devCommands), true;
    }
    return await send(env, chatId, dev === uid ? "Вы уже записаны разработчиком этого бота.\n\n" + devCommands : "Разработчик у этого бота уже назначен."), true;
  }
  if (name === "askfeedback" || name === "feedbacks") {
    if (dev !== uid) return await send(env, chatId, "Эта команда — для разработчика бота."), true;
    if (name === "feedbacks") {
      const rows = (await env.DB.prepare("SELECT at, who, username, chat, text FROM feedback ORDER BY n DESC LIMIT 10").all()).results || [];
      return await send(env, chatId, rows.length ? "Последние отзывы:\n\n" + rows.map((r) =>
        `${r.at} · ${r.who}${r.username ? " " + r.username : ""} · ${r.chat}\n${r.text}`).join("\n\n") : "Отзывов пока нет."), true;
    }
    const last = Number((await kvGet(env, "askfb")) || 0);
    if (Date.now() - last < FB_ASK_GAP_MS) return await send(env, chatId, "Просьбу уже разослал меньше двух минут назад. Подождите немного."), true;
    await kvPut(env, "askfb", String(Date.now()));
    const allowed = new Set([...ids(env.ADMIN_IDS), ...ids(env.ALLOWED_IDS)]);
    // Список пользователей начал вестись только с появлением обратной связи. Все, кому бот отвечает,
    // уже писали ему в личку раньше, поэтому недостающих дописываем из настроек; имя берём у Telegram.
    const known = new Set(((await env.DB.prepare("SELECT id FROM users").all()).results || []).map((u) => u.id));
    for (const id of allowed) {
      if (known.has(id)) continue;
      const chat = await tg(env, "getChat", { chat_id: id });
      const who = chat.ok ? fbName(chat.result) : "ID " + id;
      await env.DB.prepare("INSERT OR IGNORE INTO users (id, name, username, private, first, last, ts) VALUES (?, ?, ?, 'да', '', '', 0)")
        .bind(id, who, chat.ok && chat.result.username ? "@" + chat.result.username : "").run();
    }
    const people = ((await env.DB.prepare("SELECT id, name FROM users WHERE private = 'да'").all()).results || []).filter((u) => u.id !== uid && allowed.has(u.id));
    const text = `👋 Это бот <b>${esc(await botMe(env))}</b>.\n` + (arg ? esc(arg) + "\n" : "") +
      "\nРазработчик просит обратную связь: что неудобно, что работает не так, что добавить или переделать.\n\n" +
      "Напишите /feedback и своё пожелание одним сообщением, например:\n<code>/feedback хочу, чтобы бот …</code>\n\n" +
      "Команда работает всегда: пришла мысль — сразу пишите. Всё попадает разработчику.";
    const failed = [];
    for (const u of people) if (!(await sendHtml(env, u.id, text))) failed.push(u.name);
    return await send(env, chatId, `Просьбу оставить отзыв разослал.\nВ личку: ${people.length - failed.length} из ${people.length}. В рабочие чаты: 0 из 0.` +
      (failed.length ? `\nНе дошло: ${failed.join(", ")}.` : "")), true;
  }

  const prefix = !cmd && FB_PREFIX.test(raw);
  const replied = msg.reply_to_message && msg.reply_to_message.from && msg.reply_to_message.from.is_bot &&
    String(msg.reply_to_message.text || "").startsWith("Напишите пожелание или замечание");
  let body = null;
  if (name === "feedback") body = arg;
  else if (prefix) body = raw.replace(FB_PREFIX, "").trim();
  else if (!cmd && !isButton && (replied || waiting)) body = raw;
  if (body === null) return false;

  if (!body && !media) {
    await kvPut(env, waitKey, JSON.stringify({ ts: Date.now() }));
    return await send(env, chatId, FB_ASK, msg.message_id), true;
  }
  await kvDel(env, waitKey);
  const text = [body, media].filter(Boolean).join(" ");
  const who = fbName(msg.from), username = msg.from.username ? "@" + msg.from.username : "";

  // сначала разработчику, потом в базу: сбой одного не отменяет другое
  let delivered = "разработчик не назначен";
  if (dev) {
    let ok = null;
    try {
      ok = await sendHtml(env, dev, `💬 <b>Отзыв</b> · ${esc(await botMe(env))}\nОт: <b>${esc(who)}</b>${username ? " " + esc(username) : ""} · ID <code>${esc(uid)}</code> · личка\n\n${esc(text.slice(0, 3500))}`);
      if (media) await tg(env, "forwardMessage", { chat_id: dev, from_chat_id: chatId, message_id: msg.message_id });
    } catch (err) { console.error("feedback to dev", err); }
    delivered = ok ? "да" : "нет";
  }
  let saved = false;
  try {
    await env.DB.prepare("INSERT INTO feedback (at, who, username, uid, chat, text, version, delivered, status) VALUES (?, ?, ?, ?, 'личка', ?, ?, ?, '')")
      .bind(fbWhen(), who, username, uid, text, CODE_VERSION, delivered).run();
    saved = true;
  } catch (err) { console.error("feedback save", err); }
  const more = " Появится ещё мысль — снова /feedback и текст.";
  await send(env, chatId, delivered === "да" ? `Спасибо, ${saved ? "записал и " : ""}передал разработчику.` + more :
    saved ? "Спасибо, записал." + more : "Не получилось сохранить отзыв. Попробуйте ещё раз чуть позже.", msg.message_id);
  return true;
}

// Кнопки под полем ввода: подтверждение черновика, выгрузка отчётов, конец дня
const BTN = { app: "📱 Открыть отчёт", html: "📄 HTML-отчёт", all: "📦 Все отчёты", yes: "✅ Да, всё верно", no: "✖️ Отмена", done: "🏁 Проходки на сегодня закончил" };
function brandBtn(brand) { return "📊 " + brand; }
function keyboard(env, admin, pending) {
  if (pending) return { keyboard: [[{ text: BTN.yes }], [{ text: BTN.no }]], resize_keyboard: true };
  const app = String(env.APP_URL || "").trim() ? [[{ text: BTN.app, web_app: { url: String(env.APP_URL).trim() } }]] : [];
  if (admin) return { keyboard: [...app, [{ text: BTN.html }, ...reportBrands(env).map((b) => ({ text: brandBtn(b) }))], [{ text: BTN.all }]], resize_keyboard: true };
  return { keyboard: [[{ text: BTN.done }], ...app], resize_keyboard: true };
}
// Оболочка мини-приложения: берёт у Telegram подпись «кто открыл» и по ней запрашивает отчёт.
const APP_SHELL = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Отчёт</title>
<style>body{margin:0;font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;background:#f8f7f2;color:#22362f;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center}p{max-width:320px;padding:24px}</style>
</head><body><p id="m">Открываю отчёт…</p><script>
(function () {
  // Подпись Telegram передаёт прямо в адресе окна, поэтому страница не зависит от загрузки скрипта с telegram.org
  // (он в части сетей недоступен). Скрипт подключается следом и нужен только чтобы развернуть окно.
  var m = document.getElementById("m"), init = "";
  try { init = new URLSearchParams(location.hash.slice(1)).get("tgWebAppData") || ""; } catch (e) {}
  if (!init) try { init = sessionStorage.getItem("tgInit") || ""; } catch (e) {}
  if (!init && window.Telegram && window.Telegram.WebApp) init = window.Telegram.WebApp.initData || "";
  if (!init) { m.textContent = "Этот отчёт открывается только кнопкой «Открыть отчёт» в боте."; return; }
  try { sessionStorage.setItem("tgInit", init); } catch (e) {}
  var sc = document.createElement("script"); sc.async = true; sc.src = "https://telegram.org/js/telegram-web-app.js";
  sc.onload = function () { try { window.Telegram.WebApp.ready(); window.Telegram.WebApp.expand(); } catch (e) {} };
  document.head.appendChild(sc);
  fetch("/app/report", { method: "POST", body: init })
    .then(function (r) { return r.text().then(function (t) { return { ok: r.ok, t: t }; }); })
    .then(function (x) { if (!x.ok) { m.textContent = x.t; return; } document.open(); document.write(x.t); document.close(); })
    .catch(function () { m.textContent = "Не получилось загрузить отчёт. Закройте окно и нажмите кнопку ещё раз."; });
})();
</script></body></html>`;

// Проверка подписи Telegram: её нельзя подделать без токена бота, поэтому пересланная ссылка у чужого не откроется.
async function appUser(env, initData) {
  const params = new URLSearchParams(initData || "");
  const hash = params.get("hash") || "";
  if (!hash || !env.BOT_TOKEN) return null;
  const check = [...params.entries()].filter(([k]) => k !== "hash").map(([k, v]) => k + "=" + v).sort().join("\n");
  const enc = new TextEncoder();
  const hmac = async (key, text) => new Uint8Array(await crypto.subtle.sign("HMAC",
    await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]), enc.encode(text)));
  const sig = await hmac(await hmac(enc.encode("WebAppData"), env.BOT_TOKEN), check);
  const hex = [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
  let diff = hex.length ^ hash.length;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ (hash.charCodeAt(i) || 0);
  if (diff) return null;
  if (Math.abs(Date.now() / 1000 - Number(params.get("auth_date") || 0)) > 86400) return null;
  try { return String(JSON.parse(params.get("user") || "{}").id || "") || null; } catch (e) { return null; }
}

async function appReport(env, initData) {
  const who = await appUser(env, initData);
  if (!who) return { status: 403, body: "Не удалось подтвердить, кто открывает отчёт. Закройте окно и нажмите кнопку «Открыть отчёт» в боте ещё раз." };
  const allowed = new Set([...ids(env.ADMIN_IDS), ...ids(env.REPORT_IDS), ...ids(env.ALLOWED_IDS)]);
  if (!allowed.has(who)) { console.log("app denied", who); return { status: 403, body: "У вас нет доступа к этому отчёту." }; }
  await initDb(env);
  const uid = ambassadorId(env);
  const all = uid ? await loadVisits(env, uid) : [];
  if (!all.length) return { status: 200, body: "Проходок пока нет." };
  const sum = JSON.parse((await kvGet(env, "sum:" + uid)) || "{}");
  console.log("app opened", who);
  return { status: 200, body: renderReport(env, { days: sum.days || {}, weeks: sum.weeks || {} }, all, localNow(), await loadKpi(env, uid), await loadBuys(env, uid)) };
}

const YES_WORDS = ["да", "да, всё верно", "да всё верно", "да, все верно", "да все верно", "всё так", "все так", "всё верно", "все верно", "верно", "да, верно", "ок", "окей", "записывай", "да, записывай", "подтверждаю", "удаляй", "да, удаляй"];
const NO_WORDS = ["отмена", "отмени", "отменить", "не надо", "не записывай", "не удаляй", "нет, не надо"];
function plain(text) { return String(text || "").trim().toLowerCase().replace(/^[^a-zа-яё0-9]+/i, "").replace(/[.!\s]+$/, ""); }

// Разбор сообщения: какие проходки, что записать, что спросить
async function intake(env, uid, message, admin, foreign, sender) {
  const now = localNow();
  const hist = JSON.parse((await kvGet(env, "hist:" + sender)) || "[]").filter((h) => Date.now() - h.at < 3 * 3600000);
  const kpi = await loadKpi(env, uid);
  const buys = await loadBuys(env, uid);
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
      "\nСделки сейчас: " + JSON.stringify(buys) + "\nЗакрытые листы (верх каждого, как он выйдет в отчёте бренда):\n" +
      (await closedView(env, uid, kpi, buys)) : "",
    "Черновик, который ждёт подтверждения (ещё НЕ записан):\n" + (draft ? JSON.stringify({
      visits: draft.visits.map((v) => ({ id: v.id, mode: v.mode, guest: v.guest, date: v.date, date_label: v.date_label, venue: v.venue,
        contact: v.contact, shelf: v.shelf, note: v.note, "уже спрашивал номера": v.asked })),
      kpi: draft.kpi, purchases: draft.purchases, sheet_edits: draft.sheet_edits || [],
      close_month: draft.close_month, reopen_month: draft.reopen_month }) : "нет"),
    (admin ? "Новое сообщение администратора:\n" : "Новое сообщение амбассадора:\n") + message,
  ].filter(Boolean).join("\n\n");

  // кнопки «Да», «Отмена» и «закончил» обрабатываются без ИИ: ответ однозначный
  const quick = (draft_action, close_day) => ({ reply: "", draft_action, close_day: !!close_day, close_month: "", reopen_month: "", visits: [], kpi: [], purchases: [], sheet_edits: [] });
  const word = plain(message);
  const out = draft && YES_WORDS.includes(word) ? quick("confirm")
    : draft && NO_WORDS.includes(word) ? quick("cancel")
    : !admin && !draft && message.trim() === BTN.done ? quick("none", true)
    : await askModel(env, intakePrompt(env) + (admin ? ADMIN_PROMPT : ""), input, "intake", INTAKE_SCHEMA, "low");

  const hasWrites = (out.visits || []).some((v) => (v.id || "").trim() || (v.note || "").trim() || (v.venue || "").trim()) ||
    (admin && ((out.kpi || []).length || (out.purchases || []).length || sheetEdits(out).length || isMonth(out.close_month) || isMonth(out.reopen_month)));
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
    draft = { uid, by: sender, at: Date.now(), admin, visits,
      kpi: admin ? out.kpi || [] : [], purchases: admin ? out.purchases || [] : [], sheet_edits: admin ? sheetEdits(out) : [],
      close_month: admin && isMonth(out.close_month) ? out.close_month : "",
      reopen_month: admin && isMonth(out.reopen_month) ? out.reopen_month : "" };
    const empty = !visits.length && !draft.kpi.length && !draft.purchases.length && !draft.sheet_edits.length && !draft.close_month && !draft.reopen_month;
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

  if (res.changed) {
    state.rev = (state.rev || 0) + 1;
    state.dirtyDays = [...new Set([...(state.dirtyDays || []), ...(res.days || [])])];
  }
  if (foreign) { // администратор не трогает ход дня амбассадора
    if (res.changed) { await putState(env, uid, state); answer += "\n\nОтчёты можно выгрузить кнопками внизу."; }
    await saveHist(env, sender, hist, message, answer);
    return { answer, pending: !!draft };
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
      if ((state.rev || 0) !== state.autoRev) {
        state.needReport = true; state.auto = true; state.tries = 0;
        answer = (answer === "Понял." ? "" : answer + "\n\n") + "День закрыл. Отчёт пришлю файлами через пару минут.";
      } else {
        answer = (answer === "Понял." ? "" : answer + "\n\n") + "День закрыл. Новых данных с прошлого отчёта нет.";
      }
    }
  }
  state.lastBot = answer.slice(0, 1500);
  await putState(env, uid, state);
  await saveHist(env, sender, hist, message, answer);
  return { answer, pending: !!draft };
}

function isMonth(m) { return /^\d{4}-\d{2}$/.test(m || ""); }
function sheetEdits(out) {
  return (out.sheet_edits || []).filter((e) => isMonth(e.month) && (e.find || "").trim() && (e.find || "").trim() !== (e.replace || "").trim());
}

// Выполнение подтверждённого черновика: запись, правка и удаление проходок, KPI, закупки, месяцы
async function applyDraft(env, uid, draft, admin, state, now) {
  admin = admin && draft.admin;
  const res = { changed: false, touched: [], lines: [], days: [] };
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
      if (v) { v.deleted = 1; v.dirty = 0; await saveVisit(env, uid, v); byId.delete(v.id); res.changed = true; res.days.push(v.date); res.lines.push("Удалил: " + label(v)); }
      continue;
    }
    const isNew = !v;
    if (!v) {
      if (!note && !(item.venue || "").trim()) continue;
      v = {
        id: await nextId(env, uid), date: validDay(item.date) || now.day, date_label: "",
        venue: (item.venue || "Заведение не названо").trim(), contact: "", shelf: "",
        text: "", notes: [], asked: [], created_day: now.day, guest: item.guest === true, by: draft.by || "",
      };
      v.date_label = (item.date_label || "").trim() || ruDate(v.date);
      byId.set(v.id, v);
    } else {
      res.days.push(v.date); // если дату поменяли, прежний день тоже пересобрать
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
    v.dirty = 1; res.changed = true; res.days.push(v.date);
    await saveVisit(env, uid, v);
    res.touched.push(v.id);
    res.lines.push((isNew ? (v.guest ? "Записал контакт с гостями: " : "Записал: ") : mode === "rewrite" ? "Исправил: " : "Дополнил: ") + label(v));
  }

  if (admin) {
    const kpi = await loadKpi(env, uid);
    const buys = await loadBuys(env, uid);
    const brands = reportBrands(env);
    const canon = (b) => brands.find((x) => x.toLowerCase() === String(b || "").trim().toLowerCase());
    let kpiChanged = false, buysChanged = false;
    const fmtKg = (n) => String(round3(n)).replace(".", ",");
    for (const k of draft.kpi || []) {
      const brand = canon(k.brand);
      if (!brand || !isMonth(k.month)) continue;
      const row = ((kpi[k.month] = kpi[k.month] || {})[brand] = kpi[k.month][brand] || {});
      let touched = false;
      for (const f of ["plan_kg", "plan_visits", "plan_reports", "fact_visits", "fact_reports", "share_rub"]) {
        if (typeof k[f] === "number") { row[f] = k[f]; touched = true; }
      }
      if (touched) { kpiChanged = true; res.lines.push(`План обновлён: ${brand}, ${ruMonth(k.month)}` +
        (typeof row.plan_visits === "number" ? `, проходок ${row.plan_visits}` : "") + (typeof row.plan_kg === "number" ? `, ${fmtKg(row.plan_kg)} кг` : "")); }
    }
    for (const b of draft.purchases || []) {
      const ref = (b.ref || "").trim();
      const no = (b.order_no || "").trim();
      const brand = canon(b.brand);
      let i = ref ? buys.findIndex((x) => x.id === ref) : no && brand ? buys.findIndex((x) => x.order_no === no && x.brand === brand) : -1;
      if (b.action === "delete") {
        if (i >= 0) { const x = buys.splice(i, 1)[0]; buysChanged = true; res.lines.push(`Сделка ${x.id} удалена: ${x.brand}, ${ruDate(x.order_date)}`); }
        else res.lines.push("Сделку для удаления не нашёл: назовите её номер (С1, С2…).");
        continue;
      }
      if (i < 0 && !brand) { res.lines.push("Сделка не записана: не понял бренд."); continue; }
      const row = i >= 0 ? buys[i] : { id: "С" + (buys.reduce((n, x) => Math.max(n, Number(String(x.id || "").slice(1)) || 0), 0) + 1),
        brand, order_date: now.day, venue: "" };
      if (brand) row.brand = brand;
      if (validDay(b.order_date)) row.order_date = b.order_date;
      if ((b.venue || "").trim()) row.venue = b.venue.trim();
      if (no) row.order_no = no;
      for (const f of ["gain_kg", "order_kg", "base_kg", "order_amd", "base_amd"]) if (typeof b[f] === "number") row[f] = b[f];
      if (i < 0) buys.push(row);
      buysChanged = true;
      const g = gainOf(row);
      res.lines.push(`Сделка ${row.id} ${i < 0 ? "записана" : "обновлена"}: ${row.brand}, ${g === null ? "килограммы не названы" : fmtKg(g) + " кг в зачёт"}` +
        `${row.venue ? ", " + row.venue : ""}, ${ruDate(row.order_date)}${row.order_no ? ", заказ № " + row.order_no : ""}`);
    }
    if (kpiChanged) await kvPut(env, "kpi:" + uid, JSON.stringify(kpi));
    if (buysChanged) await kvPut(env, "buys:" + uid, JSON.stringify(buys));
    if (kpiChanged || buysChanged) res.changed = true;

    // правка текста в зафиксированных листах закрытых периодов
    if ((draft.sheet_edits || []).length) {
      const closed = JSON.parse((await kvGet(env, "closed:" + uid)) || "{}");
      let saved = false;
      for (const e of draft.sheet_edits) {
        const find = e.find.trim(), to = (e.replace || "").trim();
        if (!closed[e.month]) {
          res.lines.push(`Текст «${find}» не заменён: период ${ruMonth(e.month)} открыт, его лист собирается заново при каждой выгрузке.`);
          continue;
        }
        const one = canon(e.brand);
        for (const brand of one ? [one] : brands) {
          const sheet = closed[e.month][brand];
          if (!sheet) continue;
          let n = 0;
          for (const row of sheet.rows) for (const c of row.cells || []) {
            if (c.t === "f" || c.t === "n" || typeof c.v !== "string") continue;
            const at = c.v.toLowerCase().indexOf(find.toLowerCase());
            if (at < 0) continue;
            c.v = c.v.slice(0, at) + to + c.v.slice(at + find.length);
            n++;
          }
          if (n) { saved = true; res.lines.push(`Лист «${sheet.name}», ${brand}: «${find}» заменено на «${to}»${n > 1 ? ` (${n} раза)` : ""}.`); }
          else res.lines.push(`Лист «${sheet.name}», ${brand}: текста «${find}» в нём нет, ничего не поменял.`);
        }
      }
      if (saved) { await kvPut(env, "closed:" + uid, JSON.stringify(closed)); res.changed = true; }
    }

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
      state.dirtyDays = [...new Set([...(state.dirtyDays || []), ...(res.days || [])])];
      if (res.lines.length) await send(env, row.k.slice(6), "Ты не подтвердил запись, я сохранил её как есть, чтобы не потерялась:\n" + res.lines.join("\n"), 0, keyboard(env, false, false));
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
    const reqs = state.requests || [];
    const auto = !!state.auto;
    state.needReport = false; state.requests = []; state.auto = false; state.tries = (state.tries || 0) + 1;
    await putState(env, uid, state);
    try {
      await produce(env, uid, now, reqs, auto);
    } catch (err) {
      console.error("report error", err && err.stack ? err.stack : err);
      const fresh = await getState(env, uid);
      if (fresh.tries < 3) {
        fresh.needReport = true; fresh.auto = fresh.auto || auto;
        fresh.requests = [...reqs, ...(fresh.requests || [])];
        await putState(env, uid, fresh);
      } else {
        for (const chat of new Set(reqs.map((r) => r.by))) await send(env, chat, "Отчёт собрать не получилось: " + shortError(err) + "\nПопробуйте ещё раз кнопкой.");
      }
    }
    return;
  }
  if (!state.open) return;
  if (state.day === now.day && now.hour >= ASK_HOUR && state.askedClose !== now.day) {
    state.askedClose = now.day;
    state.lastBot = "Проходки на сегодня закончил? Если да, нажми кнопку внизу или напиши «да». Если есть что добавить, наговори.";
    await putState(env, uid, state);
    const hist = JSON.parse((await kvGet(env, "hist:" + uid)) || "[]");
    hist.push({ r: "b", t: state.lastBot, at: Date.now() });
    await kvPut(env, "hist:" + uid, JSON.stringify(hist.slice(-8)));
    await send(env, uid, state.lastBot, 0, keyboard(env, false, false));
    return;
  }
  // до утра не ответил: закрываем день сами
  if (state.day < now.day && now.hour >= AUTOCLOSE_HOUR) {
    state.open = false;
    if ((state.rev || 0) !== state.autoRev) { state.needReport = true; state.auto = true; state.tries = 0; }
    await putState(env, uid, state);
  }
}

// ---------- Отчёты ----------

// Сборка и отправка. auto — рассылка после закрытого дня (амбассадору и REPORT_IDS);
// reqs — выгрузки по кнопке: каждый файл уходит только тому, кто его попросил.
async function produce(env, uid, now, reqs, auto) {
  let state = await getState(env, uid);
  if (await applyPendingDrafts(env, uid, state, now)) { state.rev = (state.rev || 0) + 1; await putState(env, uid, state); }

  const brands = reportBrands(env);
  const want = { html: new Set(), brands: Object.fromEntries(brands.map((b) => [b, new Set()])) };
  if (auto) for (const c of new Set([uid, ...ids(env.REPORT_IDS)])) { want.html.add(c); for (const b of brands) want.brands[b].add(c); }
  for (const r of reqs) {
    if (r.kind === "html" || r.kind === "all") want.html.add(r.by);
    for (const b of brands) if (r.kind === "all" || r.kind === "brand:" + b) want.brands[b].add(r.by);
  }
  const everyone = new Set([...want.html, ...brands.flatMap((b) => [...want.brands[b]])]);
  const asked = new Set(reqs.map((r) => r.by)); // им говорим «обновлений нет», если файл прежний

  const all = await loadVisits(env, uid);
  if (!all.length) {
    for (const chat of everyone) await send(env, chat, "Проходок в базе нет: они не записаны или все удалены. Отчёт собирать не из чего.");
    return;
  }

  const sum = await ensureSummaries(env, uid, all, state, now);
  state = await getState(env, uid);
  const rev = state.rev || 0;
  const stamp = ruDate(now.day) + " " + now.time;
  let cache = JSON.parse((await kvGet(env, "files:" + uid)) || "null");
  if (!cache || cache.v !== CODE_VERSION || !cache.brands) cache = { v: CODE_VERSION, html: null, brands: {} };
  const kpi = await loadKpi(env, uid);
  const buys = await loadBuys(env, uid);
  const deliver = async (chats, f, built) => {
    for (const chat of chats) {
      await sendFile(env, chat, fromBase64(f.b64), f.type, f.name,
        !built && asked.has(chat) ? `Обновлений нет. Актуальный файл от ${f.at} по Еревану.` : f.caption);
    }
  };

  if (want.html.size) {
    let built = false;
    if (!cache.html || cache.html.rev !== rev) {
      const html = renderReport(env, sum, all, now, kpi, buys);
      cache.html = { rev, at: stamp, type: "text/html", b64: toBase64(new TextEncoder().encode(html)),
        name: (env.REPORT_FILE_PREFIX || "Gleb_Armenia") + "_" + now.day.slice(8) + "-" + now.day.slice(5, 7) + ".html",
        caption: `Внутренний отчёт на ${stamp} по Еревану: ${countLabel(all)}, заведений ${new Set(all.map((v) => v.venue)).size}.` };
      built = true;
      await kvPut(env, "files:" + uid, JSON.stringify(cache));
    }
    await deliver(want.html, cache.html, built);
  }

  const need = brands.filter((b) => want.brands[b].size);
  if (need.length) {
    let built = false;
    if (need.some((b) => !cache.brands[b] || cache.brands[b].rev !== rev) || (state.closing || []).length) {
      try {
        for (const f of await buildBrandFiles(env, uid, all, now, kpi, buys)) {
          cache.brands[f.brand] = { rev, at: stamp, type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            b64: toBase64(f.bytes), name: f.name, caption: f.caption };
        }
        built = true;
        await kvPut(env, "files:" + uid, JSON.stringify(cache));
      } catch (err) {
        console.error("brand report error", err && err.stack ? err.stack : err);
        for (const chat of new Set(need.flatMap((b) => [...want.brands[b]]))) {
          await send(env, chat, "Таблицы для брендов собрать не получилось: " + shortError(err) + "\nПопробуйте ещё раз кнопкой.");
        }
        need.length = 0;
      }
    }
    for (const b of need) if (cache.brands[b]) await deliver(want.brands[b], cache.brands[b], built);
  }

  if (auto) {
    state = await getState(env, uid);
    state.autoRev = rev;
    await putState(env, uid, state);
  }
}

async function sendFile(env, chat, bytes, type, name, caption) {
  const form = new FormData();
  form.append("chat_id", chat);
  if (caption) form.append("caption", caption);
  form.append("document", new Blob([bytes], { type }), name);
  const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendDocument`, { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) console.error("sendDocument", chat, data.description || res.status);
  await logMsg(env, "", chat, "out", "файл", (data.ok ? "" : "ошибка Telegram: " + (data.description || res.status) + "\n") + name + (caption ? "\n" + caption : ""));
}

// Понедельник недели, в которую попадает дата
function weekOf(day) {
  const d = new Date(day + "T00:00:00Z");
  return new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
}
function addDays(day, n) { return new Date(Date.parse(day + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10); }
function ruWeek(monday) {
  const end = addDays(monday, 6);
  return monday.slice(0, 7) === end.slice(0, 7)
    ? `${Number(monday.slice(8))}–${ruDateLong(end)}`
    : `${ruDateLong(monday).replace(/ \d{4}$/, "")} – ${ruDateLong(end)}`;
}

// Саммари по дням и неделям и связные тексты проходок. ИИ зовётся только для недель, где что-то менялось
// или саммари ещё нет (так при первом запуске дописывается история). Один вызов на неделю.
async function ensureSummaries(env, uid, all, state, now) {
  const sum = JSON.parse((await kvGet(env, "sum:" + uid)) || "null") || { days: {}, weeks: {} };
  const isDirty = (v) => v.dirty || !v.text;
  const days = new Set(all.map((v) => v.date));
  const weeksWithVisits = new Set(all.map((v) => weekOf(v.date)));
  for (const d of Object.keys(sum.days)) if (!days.has(d)) delete sum.days[d];
  for (const w of Object.keys(sum.weeks)) if (!weeksWithVisits.has(w)) delete sum.weeks[w];

  const dirtyDays = new Set([...(state.dirtyDays || []), ...all.filter(isDirty).map((v) => v.date)]);
  for (const d of days) if (!sum.days[d]) dirtyDays.add(d);
  const todo = new Set([...dirtyDays].map(weekOf).filter((w) => weeksWithVisits.has(w)));
  for (const w of weeksWithVisits) if (!sum.weeks[w]) todo.add(w);

  const order = [...todo].sort().reverse();
  const batch = order.slice(0, 6); // остальное допишется при следующей сборке
  for (const w of batch) {
    const list = all.filter((v) => weekOf(v.date) === w).sort((a, b) => (a.date + a.id < b.date + b.id ? -1 : 1));
    const needDays = [...new Set(list.map((v) => v.date))].filter((d) => dirtyDays.has(d) || !sum.days[d]);
    const venues = new Set(list.map((v) => v.venue));
    const history = all.filter((v) => v.date < w && venues.has(v.venue) && v.text).slice(-25);
    const block = (v) => `[${v.id}]${isDirty(v) ? " ПЕРЕПИСАТЬ" : ""}${v.guest ? " (контакт с гостями на смене, в число проходок не входит)" : ""}\n` +
      `${v.date} · ${v.venue} · ${v.contact || "—"}\n` + (v.shelf ? "Полка: " + v.shelf + "\n" : "") +
      (isDirty(v) ? "Заметки: " + visitNotes(v) : v.text);
    const input = `Неделя: ${w} – ${addDays(w, 6)} (${ruWeek(w)}).\n` +
      `Дни, по которым нужно саммари: ${needDays.join(", ") || "нет, нужно только саммари недели"}.\n\n` +
      `Проходки недели:\n\n${list.map(block).join("\n\n")}` +
      (history.length ? `\n\nИстория этих же заведений до этой недели (контекст, не пересказывать):\n\n${history.map(block).join("\n\n")}` : "");
    const out = await askModel(env, reportPrompt(env), input, "report", REPORT_SCHEMA, "medium");

    const byId = new Map(list.map((v) => [v.id, v]));
    for (const item of out.visits || []) {
      const v = byId.get(item.id);
      if (!v || !isDirty(v) || !(item.text || "").trim()) continue;
      v.text = item.text.trim(); v.dirty = 0;
      await saveVisit(env, uid, v);
    }
    for (const d of out.days || []) {
      if (!needDays.includes(d.date)) continue;
      sum.days[d.date] = { headline: (d.headline || "").trim(), points: (d.points || []).filter(Boolean), at: now.day };
    }
    if (out.week && (out.week.headline || (out.week.points || []).length)) {
      sum.weeks[w] = { headline: (out.week.headline || "").trim(), points: (out.week.points || []).filter(Boolean), at: now.day };
    }
    await kvPut(env, "sum:" + uid, JSON.stringify(sum));
  }
  for (const v of all) if (!v.text) v.text = visitNotes(v); // модель пропустила: показываем заметки как есть

  const left = new Set(order.slice(6));
  const st = await getState(env, uid);
  st.dirtyDays = [...dirtyDays].filter((d) => left.has(weekOf(d)));
  await putState(env, uid, st);
  await kvPut(env, "sum:" + uid, JSON.stringify(sum));
  return sum;
}

// Сделки амбассадора. У каждой свой номер (С1, С2…), чтобы администратор мог сослаться на неё.
// План и факт. За стартовый период (ноябрь 2026) цифры взяты из листов «Итоги за 15.11–01.12.2026»
// и дописываются один раз, если база загружена из старого отчёта и ноября в ней ещё нет.
async function loadKpi(env, uid) {
  const kpi = JSON.parse((await kvGet(env, "kpi:" + uid)) || "{}");
  if (!kpi["2026-11"] && (await kvGet(env, "closed:" + uid) || "").includes('"2026-11"')) {
    const base = { plan_visits: 15, fact_visits: 8, plan_reports: 2, fact_reports: 2, share_rub: 15000 };
    kpi["2026-11"] = { DEUS: { ...base, plan_kg: 4.4 }, Satyr: { ...base, plan_kg: 4.55 } };
    await kvPut(env, "kpi:" + uid, JSON.stringify(kpi));
  }
  return kpi;
}

async function loadBuys(env, uid) {
  const buys = JSON.parse((await kvGet(env, "buys:" + uid)) || "[]");
  let changed = false;
  let max = buys.reduce((n, b) => Math.max(n, Number(String(b.id || "").slice(1)) || 0), 0);
  for (const b of buys) {
    if (!b.id) { b.id = "С" + ++max; changed = true; }
    if (!b.order_no && b.venue === "Art Lounge Bar" && b.order_date === "2026-11-30") { b.order_no = "69671443"; changed = true; }
  }
  if (changed) await kvPut(env, "buys:" + uid, JSON.stringify(buys));
  return buys.sort((a, b) => (a.order_date + a.id < b.order_date + b.id ? -1 : 1));
}
// Сколько килограммов идёт в зачёт: названо прямо либо «заказ минус база», но не меньше нуля
function gainOf(b) {
  if (typeof b.gain_kg === "number") return Math.max(0, round3(b.gain_kg));
  return typeof b.order_kg === "number" && typeof b.base_kg === "number" ? Math.max(0, round3(b.order_kg - b.base_kg)) : null;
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

async function buildBrandFiles(env, uid, all, now, kpi, buys) {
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
      for (const brand of brands) if (closed[month][brand]) sheets[brand].push(withKpi(closed[month][brand], brand, month, kpi, buys));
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
  return brands.filter((brand) => sheets[brand].length).map((brand) => ({
    brand, bytes: buildXlsx(sheets[brand], widths), name: `${brand}_Армения_${months[months.length - 1]}.xlsx`,
    caption: `Отчёт для ${brand} на ${ruDate(now.day)}: листов ${sheets[brand].length} (${sheets[brand].map((x) => x.name).join("; ")}).` + notes[brand],
  }));
}

// Закрытый лист зафиксирован, но три строки показателей в нём всегда повторяют текущие план и факт:
// администратор может поправить их и после закрытия. Сам сохранённый лист при этом не трогаем.
function withKpi(sheet, brand, month, kpi, buys) {
  const k = (kpi[month] || {})[brand];
  const rows = sheet.rows.map((r) => ({ ...r, cells: (r.cells || []).map((c) => ({ ...c })) }));
  const h = rows.findIndex((r) => r.cells[0] && r.cells[0].v === "Показатель");
  if (h < 0 || !rows[h + 4] || !rows[h + 4].cells[0] || rows[h + 4].cells[0].v !== "Итого") return sheet;
  const mine = buys.filter((b) => b.brand === brand && b.order_date.slice(0, 7) === month && gainOf(b) !== null);
  const kg = mine.length ? round3(mine.reduce((n, b) => n + gainOf(b), 0)) : null;
  const want = [
    [k && k.plan_kg, kg],
    [k && k.plan_visits, k && k.fact_visits],
    [k && k.plan_reports, k && k.fact_reports],
  ];
  want.forEach(([plan, fact], i) => {
    const cells = rows[h + 1 + i].cells, n = h + 2 + i;
    const put = (col, v, st) => { cells[col] = { v, s: cells[col] && cells[col].s !== undefined ? cells[col].s : st, t: "n" }; };
    while (cells.length < 5) cells.push({ v: "", s: 0 });
    if (typeof plan === "number") put(2, plan, 0);
    if (typeof fact === "number") put(3, fact, i === 0 ? 6 : 0);
    const filled = (c) => c && (c.t === "f" || (c.t === "n" && typeof c.v === "number"));
    if (filled(cells[2]) && filled(cells[3]) && cells[4].t !== "f") cells[4] = { v: `B${n}*D${n}/C${n}`, s: 4, t: "f" };
  });
  return { ...sheet, rows };
}

// Верх закрытых листов текстом: чтобы ИИ видел, что в них написано и что можно поправить
async function closedView(env, uid, kpi, buys) {
  const closed = JSON.parse((await kvGet(env, "closed:" + uid)) || "{}");
  const out = [];
  for (const month of Object.keys(closed).sort()) for (const brand of Object.keys(closed[month])) {
    const sheet = withKpi(closed[month][brand], brand, month, kpi, buys);
    out.push(`[${month} · ${brand} · лист «${sheet.name}»]\n` + sheet.rows.slice(0, 12)
      .map((r) => (r.cells || []).map((c) => (c.v === undefined || c.v === null ? "" : c.t === "f" ? "(формула)" : String(c.v).slice(0, 90))).join(" | "))
      .filter((line) => line.replace(/[| ]/g, "")).join("\n"));
  }
  return out.join("\n\n") || "закрытых периодов нет";
}

// Факты KPI бренда за месяц: план и факт от администратора, прирост по закупкам
function kpiFacts(brand, month, list, kpi, buys) {
  const k = (kpi[month] || {})[brand] || null;
  const mine = buys.filter((b) => b.brand === brand && b.order_date.slice(0, 7) === month);
  const gain = gainOf;
  const gainKg = round3(mine.reduce((n, b) => n + (gain(b) || 0), 0));
  const visits = k && typeof k.fact_visits === "number" ? k.fact_visits : list.filter((v) => !v.guest).length;
  const money = mine.filter((b) => typeof b.order_amd === "number" && typeof b.base_amd === "number");
  const bonus = money.length ? Math.round(Math.max(0, money.reduce((n, b) => n + b.order_amd - b.base_amd, 0)) * BONUS_RATE * 100) / 100 : null;
  const lines = [
    ["Заказы с продаж амбассадора, кг", KPI_WEIGHTS.kg, k && k.plan_kg, gainKg],
    ["Проходки", KPI_WEIGHTS.visits, k && k.plan_visits, visits],
    ["Недельные отчёты", KPI_WEIGHTS.reports, k && k.plan_reports, k && k.fact_reports],
  ];
  const ok = (l) => typeof l[2] === "number" && l[2] > 0 && typeof l[3] === "number";
  const total = lines.reduce((n, l) => n + (ok(l) ? (l[1] * l[3]) / l[2] : 0), 0);
  const text = lines.map((l) => `${l[0]}: план ${l[2] ?? "не задан"}, факт ${l[3] ?? "нет данных"}`).join("; ") +
    `; итог KPI ${Math.round(total * 1000) / 10}%` + (k && typeof k.share_rub === "number" ? `; доля бренда ${k.share_rub} ₽` : "") +
    (bonus !== null ? `; бонус Вектор Сигма ${bonus} AMD` : "");
  return { k, mine, gain, lines, ok, bonus, text, total, counted: lines.filter(ok).length };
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
      { cells: head(["Заведение", "Дата заказа", "Номер заказа", `Среднемесячная база заказов по бренду ${brand}, кг`, `В зачёт по бренду ${brand}, кг`]) },
      ...f.mine.map((b) => ({ cells: [txt(b.venue || "—"), txt(ruDate(b.order_date)), txt(b.order_no || ""), num(b.base_kg, 6), num(f.gain(b), 6)] })));
  }
  return { name: `${from}-${to}`, rows: sheet };
}

// Минимальный xlsx без библиотек: один лист, строки-тексты, жирные заголовки, перенос текста
// Значение ячейки с формулой считаем сами и кладём в файл рядом с формулой: предпросмотр в Telegram,
// на телефоне и в «Быстром просмотре» формулы не пересчитывает и без этого показывает пустые клетки.
// Понимает числа, проценты, + - * /, скобки, ссылки A1, диапазоны и SUM, ROUND, MAX, MIN.
function cellValue(rows, i, j, depth) {
  const c = rows[i] && (rows[i].cells || [])[j];
  if (!c || c.v === "" || c.v == null) return 0;
  if (c.t === "n") return Number(c.v);
  if (c.t !== "f") return 0;
  if (depth > 20) return null;
  const src = String(c.v).replace(/\s+/g, "").replace(/^=/, "").toUpperCase();
  let p = 0;
  const ref = () => { const m = /^([A-Z])(\d+)/.exec(src.slice(p)); if (!m) return null; p += m[0].length; return [Number(m[2]) - 1, m[1].charCodeAt(0) - 65]; };
  const bad = () => { throw new Error("formula"); };
  const expr = () => { let v = term(); while (src[p] === "+" || src[p] === "-") { const o = src[p++], r = term(); v = o === "+" ? v + r : v - r; } return v; };
  const term = () => { let v = unary(); while (src[p] === "*" || src[p] === "/") { const o = src[p++], r = unary(); if (o === "/" && r === 0) bad(); v = o === "*" ? v * r : v / r; } return v; };
  const unary = () => (src[p] === "-" ? (p++, -unary()) : src[p] === "+" ? (p++, unary()) : pct(atom()));
  const pct = (v) => { while (src[p] === "%") { p++; v /= 100; } return v; };
  const args = () => {
    const list = [];
    for (;;) {
      const at = p, a = ref();
      if (a && src[p] === ":") { p++; const b = ref(); if (!b) bad();
        for (let r = a[0]; r <= b[0]; r++) for (let k = a[1]; k <= b[1]; k++) { const v = cellValue(rows, r, k, depth + 1); if (v === null) bad(); list.push(v); } }
      else { p = at; list.push(expr()); }
      if (src[p] === "," || src[p] === ";") { p++; continue; }
      if (src[p] === ")") { p++; return list; }
      bad();
    }
  };
  const atom = () => {
    if (src[p] === "(") { p++; const v = expr(); if (src[p++] !== ")") bad(); return v; }
    const num = /^\d+(\.\d+)?/.exec(src.slice(p));
    if (num) { p += num[0].length; return Number(num[0]); }
    const fn = /^(SUM|ROUND|MAX|MIN)\(/.exec(src.slice(p));
    if (fn) { p += fn[0].length; const a = args();
      if (fn[1] === "SUM") return a.reduce((x, y) => x + y, 0);
      if (fn[1] === "MAX") return Math.max(...a);
      if (fn[1] === "MIN") return Math.min(...a);
      const k = Math.pow(10, a[1] || 0); return Math.round(a[0] * k) / k; }
    const a = ref();
    if (!a) bad();
    const v = cellValue(rows, a[0], a[1], depth + 1);
    if (v === null) bad();
    return v;
  };
  try { const v = expr(); return p === src.length && Number.isFinite(v) ? Math.round(v * 1e10) / 1e10 : null; } catch (e) { return null; }
}

function buildXlsx(sheets, widths) {
  const x = (t) => esc(t).replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
  const col = (i) => String.fromCharCode(65 + i);
  const last = col(widths.length - 1);
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const calc = (rows, i, j) => cellValue(rows, i, j, 0);
  const sheetXml = (rows) => {
    const merges = [];
    const body = rows.map((row, i) => {
      const n = i + 1;
      const cells = row.cells || [];
      if (row.merge) merges.push(`<mergeCell ref="A${n}:${last}${n}"/>`);
      return `<row r="${n}">` + cells.map((c, j) =>
        !c || c.v === "" || c.v == null ? "" :
        c.t === "n" ? `<c r="${col(j)}${n}" s="${c.s}"><v>${Number(c.v)}</v></c>` :
        c.t === "f" ? `<c r="${col(j)}${n}" s="${c.s}"><f>${x(c.v)}</f>${calc(rows, i, j) === null ? "" : `<v>${calc(rows, i, j)}</v>`}</c>` :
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

// ---------- Внутренний HTML-отчёт ----------
// Один файл: календарь, итог выбранного дня или недели, проходки периода, поиск и история заведения.
// Всё нужное лежит внутри файла; если скрипты отключены, показывается обычная лента по неделям и дням.

function renderReport(env, sum, all, now, kpi, buys) {
  const name = env.AMBASSADOR_NAME || "Глеб";
  const lastRec = all.map((v) => v.created_day || "").sort().pop();
  const sorted = [...all].sort((a, b) => (a.date + a.id > b.date + b.id ? -1 : 1));
  const data = {
    days: sum.days, weeks: sum.weeks,
    visits: sorted.map((v) => ({ id: v.id, d: v.date, dl: v.date_label && v.date_label !== ruDate(v.date) ? v.date_label : "", v: v.venue,
      c: v.contact || "", g: v.guest ? 1 : 0, t: v.text, s: v.shelf || "", n: lastRec && v.created_day === lastRec ? 1 : 0 })),
  };

  // план и факт по каждому месяцу, где есть проходки, план или сделки
  const brands = reportBrands(env);
  const num = (n) => String(round3(n)).replace(".", ",");
  const kpiMonths = [...new Set([now.day.slice(0, 7), ...all.map((v) => v.date.slice(0, 7)), ...Object.keys(kpi), ...buys.map((b) => b.order_date.slice(0, 7))])].sort().reverse();
  const monthKpi = (month) => {
    const k = kpi[month] || {};
    const plans = brands.map((b) => (k[b] || {}).plan_visits).filter((x) => typeof x === "number");
    const facts = brands.map((b) => (k[b] || {}).fact_visits).filter((x) => typeof x === "number");
    return [{ t: "Проходки", f: facts.length ? Math.max(...facts) : all.filter((v) => v.date.slice(0, 7) === month && !v.guest).length, p: plans.length ? Math.max(...plans) : null, u: "" },
      ...brands.map((b) => ({ t: `${b}, кг с продаж амбассадора`, u: " кг", p: typeof (k[b] || {}).plan_kg === "number" ? k[b].plan_kg : null,
        f: round3(buys.filter((x) => x.brand === b && x.order_date.slice(0, 7) === month).reduce((n, x) => n + (gainOf(x) || 0), 0)) })),
      (() => {
        const rp = brands.map((b) => (k[b] || {}).plan_reports).filter((x) => typeof x === "number");
        const rf = brands.map((b) => (k[b] || {}).fact_reports).filter((x) => typeof x === "number");
        return { t: "Недельные отчёты", u: "", p: rp.length ? Math.max(...rp) : null, f: rf.length ? Math.max(...rf) : 0 };
      })()];
  };
  data.kpi = Object.fromEntries(kpiMonths.map((m) => [m, monthKpi(m)]));
  // общее выполнение KPI по каждому бренду: тот же расчёт, что в таблицах брендов
  data.kpiNote = `Веса: заказы ${Math.round(KPI_WEIGHTS.kg * 100)}%, проходки ${Math.round(KPI_WEIGHTS.visits * 100)}%, недельные отчёты ${Math.round(KPI_WEIGHTS.reports * 100)}%.`;
  data.kpiTotal = Object.fromEntries(kpiMonths.map((m) => {
    const list = all.filter((v) => v.date.slice(0, 7) === m);
    return [m, brands.map((b) => { const f = kpiFacts(b, m, list, kpi, buys); return { t: b, n: f.counted, pct: f.counted ? Math.round(f.total * 1000) / 10 : null }; })];
  }));
  const totalHtml = (m) => {
    const t = data.kpiTotal[m].filter((x) => x.pct !== null);
    if (!t.length) return "";
    return `<div class="kt"><small>Общее выполнение KPI</small><div class="kv">${t.map((x) => `<span>${esc(x.t)} <b>${num(x.pct)}%</b></span>`).join("")}</div>` +
      `<em>${data.kpiNote}` +
      `${t.some((x) => x.n < 3) ? " Посчитано не по всем показателям: где-то не задан план или факт." : ""}</em></div>`;
  };
  const card = (c) => {
    const pct = typeof c.p === "number" && c.p > 0 ? Math.min(100, Math.round((c.f / c.p) * 100)) : null;
    return `<div class="k"><small>${esc(c.t)}</small><b>${num(c.f)}${c.u}${pct === null ? "" : ` <span>из ${num(c.p)}${c.u}</span>`}</b>` +
      (pct === null ? `<em>план не задан</em>` : `<div class="bar"><i style="width:${pct}%"></i></div><em>${pct}%</em>`) + `</div>`;
  };
  // Вид без скриптов. Просмотрщик Telegram на телефоне скрипты не выполняет, поэтому календарь, недели,
  // вкладки и заведения здесь сделаны на переключателях (radio + label) и стилях: нажатие на подпись
  // отмечает скрытый переключатель, а стили показывают нужный блок. Поиска по слову в этом виде нет.
  const sumHtml = (x) => (!x ? `<p class="empty">Итог появится после следующей выгрузки.</p>` :
    `${x.headline ? `<p class="lead">${esc(x.headline)}</p>` : ""}<ul>${(x.points || []).map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`);
  const dayList = [...new Set(sorted.map((v) => v.date))];          // от нового к старому
  const weekList = [...new Set(sorted.map((v) => weekOf(v.date)))];
  const venues = [...new Set(sorted.map((v) => v.venue))].sort((x, y) => x.localeCompare(y, "ru"));
  const vIdx = Object.fromEntries(venues.map((v, i) => [v, i]));
  const firstMonth = dayList.length ? dayList[dayList.length - 1].slice(0, 7) : now.day.slice(0, 7);
  const lastMonth = [now.day.slice(0, 7), dayList[0] ? dayList[0].slice(0, 7) : ""].sort().pop();
  const calMonths = [];
  for (let m = firstMonth; m <= lastMonth; m = addDays(m + "-28", 7).slice(0, 7)) calMonths.push(m);
  const selDay = dayList[0] || "";
  const radio = (group, id, on) => `<input type="radio" class="rx" name="${group}" id="${id}"${on ? " checked" : ""}>`;
  const radios = kpiMonths.map((m, i) => radio("km", "km-" + m, i === 0)).join("") +
    calMonths.map((m) => radio("cm", "cm-" + m, m === (selDay ? selDay.slice(0, 7) : lastMonth))).join("") +
    dayList.map((d) => radio("s", "s-d-" + d, d === selDay)).join("") + weekList.map((w) => radio("s", "s-w-" + w)).join("") +
    venues.map((v, i) => radio("s", "s-p-" + i)).join("") + radio("s", "s-list");
  const show = [...kpiMonths.map((m) => `#km-${m}:checked~.nj .km-${m}`), ...calMonths.map((m) => `#cm-${m}:checked~.nj .cm-${m}`),
    ...dayList.map((d) => `#s-d-${d}:checked~.nj .sd-${d}`), ...weekList.map((w) => `#s-w-${w}:checked~.nj .sw-${w}`),
    ...venues.map((v, i) => `#s-p-${i}:checked~.nj .sp-${i}`), `#s-list:checked~.nj .slist`].join(",") + `{display:block}`;
  const lit = [...dayList.map((d) => `#s-d-${d}:checked~.nj .c[for="s-d-${d}"]`), ...weekList.map((w) => `#s-w-${w}:checked~.nj .wkb[for="s-w-${w}"]`)].join(",") +
    `{background:#276554;color:#fff;border-color:#276554}`;
  // пока открыт список заведений или история заведения, календарь убираем: иначе на телефоне
  // нужный блок оказывается под календарём, за пределами экрана, и кажется, что кнопка не сработала
  const picking = ["#s-list", ...venues.map((v, i) => "#s-p-" + i)];
  const hideCal = picking.map((x) => `${x}:checked~.nj .side`).join(",") + `{display:none}` +
    picking.map((x) => `${x}:checked~.nj .main`).join(",") + `{grid-column:1/-1}` +
    `#s-list:checked~.nj .pick{display:none}`;

  const njKpi = kpiMonths.map((m, i) => {
    const arrow = (j, sign) => (kpiMonths[j] ? `<label class="btn" for="km-${kpiMonths[j]}">${sign}</label>` : `<i class="btn off">${sign}</i>`);
    return `<div class="sx km-${m}"><div class="kh">${arrow(i + 1, "‹")}<h2>План и факт: ${esc(ruMonth(m))}</h2>${arrow(i - 1, "›")}</div>` +
      `<div class="ks">${data.kpi[m].map(card).join("")}</div>${totalHtml(m)}</div>`;
  }).join("");

  const perDay = {}, perWeek = {};
  for (const v of sorted) { perDay[v.date] = (perDay[v.date] || 0) + 1; perWeek[weekOf(v.date)] = (perWeek[weekOf(v.date)] || 0) + 1; }
  const njCal = calMonths.map((m, i) => {
    const arrow = (j, sign) => (calMonths[j] ? `<label class="btn" for="cm-${calMonths[j]}">${sign}</label>` : `<i class="btn off">${sign}</i>`);
    let rows = "";
    for (let w = weekOf(m + "-01"); w.slice(0, 7) <= m; w = addDays(w, 7)) {
      rows += perWeek[w] ? `<label class="wkb has" for="s-w-${w}">${perWeek[w]}</label>` : `<i class="wkb">·</i>`;
      for (let k = 0; k < 7; k++) {
        const d = addDays(w, k), cls = "c" + (d.slice(0, 7) === m ? " in" : "") + (d === now.day ? " now" : "");
        rows += perDay[d] && d.slice(0, 7) === m ? `<label class="${cls} has" for="s-d-${d}">${Number(d.slice(8))}<sup>${perDay[d]}</sup></label>` : `<i class="${cls}">${Number(d.slice(8))}</i>`;
      }
    }
    const title = ruMonth(m);
    return `<div class="sx cm-${m}"><div class="calh">${arrow(i - 1, "‹")}<b>${esc(title[0].toUpperCase() + title.slice(1))}</b>${arrow(i + 1, "›")}</div>` +
      `<div class="grid"><span>Нед.</span>${["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].map((x) => `<span>${x}</span>`).join("")}${rows}</div></div>`;
  }).join("");

  const shortDay = (d) => ruDateLong(d).replace(/ \d{4}$/, "");
  const tabs = (dayId, dayLabel, week, onWeek) =>
    `<div class="tabs"><label class="tab${onWeek ? "" : " on"}" for="${dayId}"><span class="tt">По дням</span><span class="tp">${esc(dayLabel)}</span><span class="th">итог одного выхода</span></label>` +
    `<label class="tab${onWeek ? " on" : ""}" for="s-w-${week}"><span class="tt">По неделям</span><span class="tp">${esc(ruWeek(week).replace(/ \d{4}$/, ""))}</span><span class="th">сводка всех выходов за неделю</span></label></div>`;
  const njDays = dayList.map((d, i) => {
    const step = (j, text) => (dayList[j] ? `<label class="btn" for="s-d-${dayList[j]}">${text}</label>` : `<i class="btn off">${text}</i>`);
    const list = sorted.filter((v) => v.date === d);
    return `<div class="card sx sd-${d}">${tabs("s-d-" + d, shortDay(d), weekOf(d), false)}<div class="kick">Итог дня</div><h2>${esc(ruDateLong(d))}</h2>` +
      `<div class="chips"><span class="chip">${esc(countLabel(list))}</span></div>${sumHtml(sum.days[d])}` +
      `<div class="nav">${step(i + 1, "← Предыдущий день")}${step(i - 1, "Следующий день →")}</div></div>`;
  }).join("");
  const njWeeks = weekList.map((w) => {
    const days = dayList.filter((d) => weekOf(d) === w);
    return `<div class="card sx sw-${w}">${tabs("s-d-" + days[0], shortDay(days[0]), w, true)}<div class="kick">Итог недели</div><h2>${esc(ruWeek(w))}</h2>` +
      `<div class="chips"><span class="chip">${esc(countLabel(sorted.filter((v) => weekOf(v.date) === w)))}</span><span class="chip">выходов: ${days.length}</span></div>${sumHtml(sum.weeks[w])}` +
      `<ul class="dl">${[...days].reverse().map((d) => `<li><label for="s-d-${d}"><b>${esc(shortDay(d))}</b>${sum.days[d] && sum.days[d].headline ? " · " + esc(sum.days[d].headline) : ""}</label></li>`).join("")}</ul></div>`;
  }).join("");
  const njVenues = venues.map((name, i) => {
    const list = sorted.filter((v) => v.venue === name);
    return `<div class="card sx sp-${i}"><div class="kick">История заведения</div><h2>${esc(name)}</h2>` +
      `<div class="chips"><span class="chip">${esc(countLabel(list))}</span><span class="chip">последний раз ${esc(ruDate(list[0].date))}</span></div>` +
      `<div class="nav"><label class="btn" for="s-list">← Все заведения</label>${selDay ? `<label class="btn" for="s-d-${selDay}">К календарю</label>` : ""}</div></div>`;
  }).join("");
  // открытый список начинается с такой же кнопки на том же месте: повторное нажатие сворачивает его
  const njList = `<div class="sx slist">${selDay ? `<div class="tools"><label class="btn wide open" for="s-d-${selDay}">Все заведения ▴</label></div>` : ""}` +
    `<div class="card"><div class="kick">Выберите заведение</div><ul class="dl first">` +
    venues.map((name, i) => `<li><label for="s-p-${i}"><b>${esc(name)}</b> · ${esc(countLabel(sorted.filter((v) => v.venue === name)))}</label></li>`).join("") +
    `</ul></div></div>`;
  const njVisits = sorted.map((v) =>
    `<div class="v sx sd-${v.date} sw-${weekOf(v.date)} sp-${vIdx[v.venue]}"><div class="t"><label class="vn" for="s-p-${vIdx[v.venue]}">${esc(v.venue)}</label>` +
    `${v.guest ? `<span class="tag g">контакт с гостями</span>` : ""}</div>` +
    `<small>${esc([v.id, v.date_label || ruDate(v.date), v.contact].filter(Boolean).join(" · "))}</small>` +
    `<p>${esc(v.text)}</p>${v.shelf ? `<p><small><b>Полка:</b> ${esc(v.shelf)}</small></p>` : ""}</div>`).join("");
  const fallback = `<style>${show}${lit}${hideCal}</style>${radios}<div class="nj"><section class="kpi">${njKpi}</section>` +
    `<div class="tools pick"><label class="btn wide" for="s-list">Все заведения ▾</label></div>` +
    `<div class="wrap"><div class="side"><div class="cal">${njCal}<small class="leg">Число — итог одного дня. Кнопка в колонке «Нед.» — сводка всей недели. Обведён день, когда собран отчёт.</small></div></div>` +
    `<div class="main">${njDays}${njWeeks}${njVenues}${njList}${njVisits}</div></div>` +
    `<small class="leg">Поиск по слову работает, когда отчёт открыт на компьютере.</small></div>`;
  const kpiStrip = `<section class="kpi" id="kpi"></section>`;

  const css = `*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}body{margin:auto;max-width:1120px;padding:28px 4vw 60px;background:#faf8f3;color:#243833;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}button{-webkit-tap-highlight-color:transparent}` +
    `h1{font:bold clamp(30px,5vw,48px)/1.05 Georgia,serif;margin:.2em 0 .1em}h2{font-size:20px;margin:0 0 10px}h3{margin:26px 0 6px;color:#276554}small,em{color:#5b7068;font-style:normal;font-size:13px}` +
    `p{margin:.4em 0 .8em}a{color:#186247}aside{background:#e2eee6;padding:14px 18px;border-radius:10px;margin:8px 0 14px}aside ul{margin:6px 0 0;padding-left:20px}li{margin:6px 0}` +
    `article{padding:12px 0;border-bottom:1px solid #d5dad3}` +
    `.kpi{margin:22px 0 26px}.kpi h2{margin-top:18px}.kh{display:flex;align-items:center;gap:10px;margin-bottom:10px}.kh h2{margin:0}.ks{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px}.k{background:#fff;border:1px solid #d5dad3;border-radius:12px;padding:14px 16px}` +
    `.k b{display:block;font-size:26px;line-height:1.2;margin:4px 0 8px}.k b span{font-size:15px;font-weight:400;color:#5b7068}.bar{height:8px;background:#e6ebe6;border-radius:5px;overflow:hidden;margin-bottom:4px}.bar i{display:block;height:100%;background:#276554;border-radius:5px}` +
    `.kt{margin-top:12px;background:#276554;color:#fff;border-radius:12px;padding:14px 16px}.kt small{display:block;color:#cfe3da;font-size:13px;text-transform:uppercase;letter-spacing:.06em}.kv{display:flex;flex-wrap:wrap;gap:6px 28px;margin:6px 0}.kv span{font-size:17px}.kv b{font-size:26px;margin-left:4px}.kt em{display:block;font-style:normal;font-size:13px;color:#cfe3da}` +
    `.tools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin:0 0 18px}.seg{display:inline-flex;border:1px solid #276554;border-radius:10px;overflow:hidden}` +
    `.seg button{border:0;background:#fff;color:#276554;padding:9px 18px;font:inherit;cursor:pointer}.seg button.on{background:#276554;color:#fff}` +
    `.tools input,.tools select{font:inherit;font-size:16px;height:46px;padding:0 14px;border:1px solid #b9c4bd;border-radius:10px;background-color:#fff;color:#243833;min-width:0;margin:0;-webkit-appearance:none;appearance:none;outline:none}` +
    `.tools input:focus,.tools select:focus{border-color:#276554;box-shadow:0 0 0 3px rgba(39,101,84,.18)}.tools input{flex:1 1 220px}` +
    `.tools select{flex:0 1 250px;max-width:100%;padding-right:38px;cursor:pointer;background-image:url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='12' height='8'><path d='M1 1l5 5 5-5' fill='none' stroke='%23276554' stroke-width='2' stroke-linecap='round'/></svg>");background-repeat:no-repeat;background-position:right 14px center}.tools .btn{height:46px}` +
    `.btn{font:inherit;border:1px solid #b9c4bd;background:#fff;color:#243833;border-radius:10px;padding:8px 12px;cursor:pointer}.btn[disabled]{opacity:.35;cursor:default}` +
    `.wrap{display:grid;grid-template-columns:316px minmax(0,1fr);gap:30px;align-items:start}.side{position:sticky;top:14px}` +
    `.cal{background:#fff;border:1px solid #d5dad3;border-radius:14px;padding:14px}.calh{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}.calh b{font-size:16px}` +
    `.grid{display:grid;grid-template-columns:30px repeat(7,1fr);gap:3px;align-items:center}.grid span{text-align:center;font-size:12px;color:#5b7068;padding:4px 0}` +
    `.c{position:relative;aspect-ratio:1;border:0;border-radius:9px;background:none;font:inherit;font-size:14px;color:#9aa8a1;cursor:pointer;padding:0}` +
    `.c.in{color:#243833}.c.has{background:#e2eee6;color:#1c4a3d;font-weight:600}.c.wk{box-shadow:inset 0 0 0 2px #9cc5b3}.c.sel{background:#276554;color:#fff;box-shadow:none}` +
    `.c.now{box-shadow:inset 0 0 0 2px #c9862b}.c.now.sel{box-shadow:inset 0 0 0 2px #f0c27a}.c sup{position:absolute;top:2px;right:4px;font-size:10px;font-weight:400;opacity:.8}.wkb{height:26px;border:1px solid #d5dad3;border-radius:7px;background:#fff;color:#9aa8a1;font:inherit;font-size:12px;cursor:pointer;padding:0}.wkb.has{border-color:#276554;color:#276554;font-weight:600}.wkb.sel{background:#276554;color:#fff}.tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:-4px 0 16px}.tab{border:1px solid #d5dad3;border-radius:11px;background:#faf8f3;padding:9px 12px;text-align:left;font:inherit;color:#5b7068;cursor:pointer;display:grid;gap:1px}.tab .tt{font-size:12px;text-transform:uppercase;letter-spacing:.05em}.tab .tp{font-weight:700;font-size:16px;color:#243833}.tab .th{font-size:12px}.tab.on{background:#276554;border-color:#276554;color:#d9eae2}.tab.on .tp{color:#fff}.lnk{display:block;border:0;background:none;font:inherit;color:#186247;cursor:pointer;padding:12px 0 0;text-align:left;text-decoration:underline}.sub{margin-top:14px;font-size:13px;color:#5b7068}.leg{margin-top:10px;display:block}` +
    `.card{background:#fff;border:1px solid #d5dad3;border-radius:14px;padding:18px 20px;margin-bottom:18px}.kick{text-transform:uppercase;letter-spacing:.06em;font-size:12px;color:#276554;font-weight:600}` +
    `.card h2{font:bold 26px/1.15 Georgia,serif;margin:4px 0 8px}.chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}.chip{background:#eef1ec;border-radius:20px;padding:3px 11px;font-size:13px;color:#3c5249}` +
    `.lead{font-size:18px;font-weight:600;line-height:1.35;margin:0 0 8px}.card ul{margin:0;padding-left:20px}.nav{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}` +
    `.dl{list-style:none;padding:0;margin:12px 0 0}.dl li{margin:0;border-top:1px solid #e3e7e2}.dl button{display:block;width:100%;text-align:left;border:0;background:none;font:inherit;color:inherit;padding:10px 0;cursor:pointer}.dl b{color:#186247}` +
    `.v{background:#fff;border:1px solid #d5dad3;border-radius:12px;padding:14px 18px;margin-bottom:10px}.v .t{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline}` +
    `.vn{border:0;background:none;font:inherit;font-weight:700;font-size:17px;color:#186247;cursor:pointer;padding:0;text-align:left}.tag{background:#f3e3a3;border-radius:4px;padding:0 6px;font-size:12px}.tag.g{background:#e6e3f3}` +
    `.v p{margin:8px 0 0}.dh{margin:22px 0 8px;color:#276554;font-weight:700}.empty{color:#5b7068;padding:10px 0}` +
    `.rx,.sx{display:none}.nj label{cursor:pointer;-webkit-tap-highlight-color:transparent}.nj .c,.nj .wkb{display:flex;align-items:center;justify-content:center;font-style:normal}.nj .c{min-height:36px}` +
    `.nj .btn{display:inline-flex;align-items:center;justify-content:center;font-style:normal;min-width:40px}.btn.off{opacity:.35}.btn.wide{flex:1 1 100%;height:46px;justify-content:space-between;padding:0 14px;color:#276554;font-weight:600}.btn.wide.open{border-color:#276554;box-shadow:0 0 0 3px rgba(39,101,84,.18)}.dl.first{margin-top:4px}.dl.first li:first-child{border-top:0}` +
    `.nj .tab{margin:0}.nj .vn{display:inline-block;padding:4px 0;text-decoration:underline}.nj .dl label{display:block;padding:12px 0}.nj .kpi{margin-top:6px}.nj .card .empty{margin:0}` +
    `@media(max-width:860px){.wrap{grid-template-columns:minmax(0,1fr);gap:16px}.side{position:static}.c{font-size:15px}}` +
    `@media(max-width:600px){body{padding:18px 14px 48px}h1{font-size:30px}` +
    `.kpi{margin:16px 0 18px}.kh{justify-content:space-between}.kh h2{font-size:17px;text-align:center;flex:1}.ks{grid-template-columns:1fr;gap:8px}` +
    `.k{display:grid;grid-template-columns:1fr auto;align-items:baseline;gap:2px 10px;padding:11px 14px}.k small{grid-column:1}.k b{grid-column:2;grid-row:1;font-size:19px;margin:0;text-align:right}.k b span{font-size:13px}` +
    `.k .bar{grid-column:1 / -1;margin:6px 0 0}.k em{grid-column:1 / -1;font-size:12px}` +
    `.tools{gap:8px;margin-bottom:14px}.tools input,.tools select{flex:1 1 100%}.tools .btn{flex:1 1 100%}` +
    `.cal{padding:12px}.grid{grid-template-columns:32px repeat(7,minmax(0,1fr));gap:3px}.c{aspect-ratio:auto;height:42px;font-size:16px}.wkb{height:34px;font-size:13px}.calh .btn{min-width:44px;min-height:44px}` +
    `.card{padding:14px 14px 16px;border-radius:12px}.card h2{font-size:22px}.lead{font-size:17px}.tabs{margin:0 0 14px}.tab{padding:8px 10px}.tab .tp{font-size:15px}` +
    `.nav .btn{flex:1 1 0;min-height:44px;padding:8px 6px;font-size:14px}.dl button{padding:12px 0}.v{padding:13px 14px}.vn{font-size:16px}.btn{min-height:40px}}`;

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(name)} · полевой отчёт</title><style>${css}</style></head><body>` +
    `<header><small>Вектор Сигма · Армения · обновлено ${esc(ruDate(now.day))} в ${esc(now.time)} по Еревану</small><h1>${esc(env.REPORT_TITLE || "Проходки амбассадора")}</h1>` +
    `<small>Всего: ${esc(countLabel(all))}, заведений ${new Set(all.map((v) => v.venue)).size}.</small></header>` +
    `<div id="static">${fallback}</div>` + kpiStrip + `<div id="app"></div>` +
    `<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>` +
    `<script>var __name=function(f){return f};(${clientApp.toString()})();</script></body></html>`;
}

// Код, который выполняется в самом отчёте (в браузере). На сервере не вызывается.
function clientApp() {
  var D = JSON.parse(document.getElementById("data").textContent);
  var app = document.getElementById("app");
  if (!D.visits.length) return;
  document.getElementById("static").style.display = "none";
  var MG = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  var MN = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
  var WD = ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"];
  function pd(s) { var p = s.split("-"); return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2])); }
  function iso(d) { return d.toISOString().slice(0, 10); }
  function add(s, n) { return iso(new Date(pd(s).getTime() + n * 864e5)); }
  function monday(s) { return add(s, -((pd(s).getUTCDay() + 6) % 7)); }
  function longDate(s) { var d = pd(s); return d.getUTCDate() + " " + MG[d.getUTCMonth()] + " " + d.getUTCFullYear(); }
  function shortDate(s) { var d = pd(s); return d.getUTCDate() + " " + MG[d.getUTCMonth()]; }
  function weekTitle(m) { var e = add(m, 6); return (m.slice(0, 7) === e.slice(0, 7) ? String(pd(m).getUTCDate()) : shortDate(m)) + " – " + longDate(e); }
  function pl(n, a, b, c) { var m = n % 100, k = n % 10; return n + " " + (k === 1 && m !== 11 ? a : k >= 2 && k <= 4 && (m < 12 || m > 14) ? b : c); }
  function norm(t) { return String(t).toLowerCase().replace(/ё/g, "е"); }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

  var byDay = {}, venues = {};
  D.visits.forEach(function (v) { (byDay[v.d] = byDay[v.d] || []).push(v); venues[v.v] = (venues[v.v] || 0) + 1; });
  var dayKeys = Object.keys(byDay).sort();
  var weekKeys = dayKeys.map(monday).filter(function (w, i, a) { return a.indexOf(w) === i; });
  var S = { mode: "day", sel: dayKeys[dayKeys.length - 1], q: "", ven: "" };
  S.cal = S.sel.slice(0, 7);

  // каркас
  var tools = el("div", "tools");
  var MS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  function tiny(s) { var d = pd(s); return d.getUTCDate() + " " + MS[d.getUTCMonth()]; }
  var q = el("input"); q.type = "search"; q.placeholder = "Поиск: заведение, имя, вкус, бренд";
  var ven = el("select"); ven.appendChild(new Option("Все заведения", ""));
  Object.keys(venues).sort(function (a, b) { return a.localeCompare(b, "ru"); }).forEach(function (n) { ven.appendChild(new Option(n + " (" + venues[n] + ")", n)); });
  var reset = el("button", "btn", "Сбросить");
  tools.appendChild(q); tools.appendChild(ven); tools.appendChild(reset);
  var wrap = el("div", "wrap"), side = el("div", "side"), main = el("div");
  wrap.appendChild(side); wrap.appendChild(main);
  var kpiBox = document.getElementById("kpi"), kpiKeys = Object.keys(D.kpi || {}).sort();
  function fmt(n) { return String(Math.round(n * 1000) / 1000).replace(".", ","); }
  function shiftMonth(m, n) { return iso(new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 1 + n, 1))).slice(0, 7); }
  // план и факт показываются за тот месяц, который открыт в календаре
  function renderKpi() {
    if (!kpiBox) return;
    kpiBox.innerHTML = "";
    var m = S.cal, cards = D.kpi[m], head = el("div", "kh"), a = el("button", "btn", "‹"), b = el("button", "btn", "›");
    a.onclick = function () { S.cal = shiftMonth(m, -1); renderKpi(); renderCal(); };
    b.onclick = function () { S.cal = shiftMonth(m, 1); renderKpi(); renderCal(); };
    a.disabled = !kpiKeys.length || m <= kpiKeys[0]; b.disabled = !kpiKeys.length || m >= kpiKeys[kpiKeys.length - 1];
    head.appendChild(a); head.appendChild(el("h2", "", "План и факт: " + MN[+m.slice(5, 7) - 1].toLowerCase() + " " + m.slice(0, 4))); head.appendChild(b);
    kpiBox.appendChild(head);
    if (!cards) { kpiBox.appendChild(el("p", "empty", "За этот месяц нет ни проходок, ни плана.")); return; }
    var row = el("div", "ks");
    cards.forEach(function (c) {
      var k = el("div", "k"), val = el("b", "", fmt(c.f) + c.u), has = typeof c.p === "number" && c.p > 0;
      k.appendChild(el("small", "", c.t));
      if (has) { val.appendChild(document.createTextNode(" ")); val.appendChild(el("span", "", "из " + fmt(c.p) + c.u)); }
      k.appendChild(val);
      if (has) {
        var pct = Math.min(100, Math.round(c.f / c.p * 100)), bar = el("div", "bar"), fill = el("i");
        fill.style.width = pct + "%"; bar.appendChild(fill); k.appendChild(bar); k.appendChild(el("em", "", pct + "%"));
      } else k.appendChild(el("em", "", "план не задан"));
      row.appendChild(k);
    });
    kpiBox.appendChild(row);
    var tot = ((D.kpiTotal || {})[m] || []).filter(function (x) { return x.pct !== null; });
    if (tot.length) {
      var box = el("div", "kt"), vals = el("div", "kv"), part = false;
      box.appendChild(el("small", "", "Общее выполнение KPI"));
      tot.forEach(function (x) { var sp = el("span", "", x.t + " "); sp.appendChild(el("b", "", fmt(x.pct) + "%")); vals.appendChild(sp); if (x.n < 3) part = true; });
      box.appendChild(vals);
      box.appendChild(el("em", "", D.kpiNote + (part ? " Посчитано не по всем показателям: где-то не задан план или факт." : "")));
      kpiBox.appendChild(box);
    }
  }
  app.appendChild(tools); app.appendChild(wrap);

  // две вкладки на карточке итога: один и тот же период в двух масштабах
  function tabs(card) {
    var w = monday(S.sel), row = el("div", "tabs");
    function tab(mode, title, period, hint) {
      var b = el("button", "tab" + (S.mode === mode ? " on" : ""));
      b.appendChild(el("span", "tt", title)); b.appendChild(el("span", "tp", period)); b.appendChild(el("span", "th", hint));
      b.onclick = function () { S.mode = mode; if (mode === "day" && !byDay[S.sel]) { var inWeek = dayKeys.filter(function (d) { return monday(d) === w; }); S.sel = inWeek.length ? inWeek[inWeek.length - 1] : nearest(S.sel); } render(); };
      row.appendChild(b);
    }
    tab("day", "По дням", tiny(S.sel), "итог одного выхода");
    tab("week", "По неделям", tiny(w) + " – " + tiny(add(w, 6)), "сводка всех выходов за неделю");
    card.appendChild(row);
  }
  q.oninput = function () { S.q = q.value.trim(); render(); };
  ven.onchange = function () { S.ven = ven.value; render(); };
  reset.onclick = function () { S.q = ""; S.ven = ""; q.value = ""; ven.value = ""; render(); };

  function nearest(d) { var best = dayKeys[dayKeys.length - 1]; for (var i = 0; i < dayKeys.length; i++) if (dayKeys[i] <= d) best = dayKeys[i]; return best; }
  function go(d) { S.sel = d; S.cal = d.slice(0, 7); render(); }

  function renderCal() {
    side.innerHTML = "";
    var cal = el("div", "cal"), h = el("div", "calh");
    var prev = el("button", "btn", "‹"), next = el("button", "btn", "›");
    var y = +S.cal.slice(0, 4), m = +S.cal.slice(5, 7);
    prev.onclick = function () { var d = new Date(Date.UTC(y, m - 2, 1)); S.cal = iso(d).slice(0, 7); renderKpi(); renderCal(); };
    next.onclick = function () { var d = new Date(Date.UTC(y, m, 1)); S.cal = iso(d).slice(0, 7); renderKpi(); renderCal(); };
    h.appendChild(prev); h.appendChild(el("b", "", MN[m - 1] + " " + y)); h.appendChild(next);
    var g = el("div", "grid");
    ["Нед.", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"].forEach(function (w) { g.appendChild(el("span", "", w)); });
    var first = S.cal + "-01", start = monday(first), selWeek = monday(S.sel), searching = S.q || S.ven;
    var nd = new Date(), today = nd.getFullYear() + "-" + ("0" + (nd.getMonth() + 1)).slice(-2) + "-" + ("0" + nd.getDate()).slice(-2);
    for (var i = 0; i < 42; i++) {
      var d = add(start, i);
      if (i >= 35 && d.slice(0, 7) !== S.cal) break;
      if (i % 7 === 0) { // кнопка недели: сколько проходок за строку
        var cnt = 0; for (var j = 0; j < 7; j++) cnt += (byDay[add(d, j)] || []).length;
        var wb = el("button", "wkb" + (cnt ? " has" : "") + (!searching && S.mode === "week" && d === selWeek ? " sel" : ""), cnt ? String(cnt) : "·");
        wb.title = cnt ? "Сводка недели: " + pl(cnt, "проходка", "проходки", "проходок") : "На этой неделе проходок не было";
        (function (d) { wb.onclick = function () { S.q = ""; S.ven = ""; q.value = ""; ven.value = ""; S.mode = "week"; go(d); }; })(d);
        g.appendChild(wb);
      }
      var c = el("button", "c", String(pd(d).getUTCDate()));
      if (d.slice(0, 7) === S.cal) c.className += " in";
      if (byDay[d]) { c.className += " has"; c.appendChild(el("sup", "", String(byDay[d].length))); c.title = pl(byDay[d].length, "проходка", "проходки", "проходок"); }
      if (!searching && S.mode === "week" && monday(d) === selWeek) c.className += " wk";
      if (!searching && S.mode === "day" && d === S.sel) c.className += " sel";
      if (d === today) { c.className += " now"; c.title = "Сегодня" + (c.title ? " · " + c.title : ""); }
      (function (d) { c.onclick = function () { S.q = ""; S.ven = ""; q.value = ""; ven.value = ""; S.mode = "day"; go(d); }; })(d);
      g.appendChild(c);
    }
    cal.appendChild(h); cal.appendChild(g);
    cal.appendChild(el("small", "leg", "Число — итог одного дня. Кнопка в колонке «Нед.» — сводка всей недели. Сегодняшний день обведён."));
    if (today.slice(0, 7) !== S.cal) {
      var jump = el("button", "lnk", "К сегодняшнему дню →");
      jump.onclick = function () { S.cal = today.slice(0, 7); renderKpi(); renderCal(); };
      cal.appendChild(jump);
    }
    side.appendChild(cal);
  }

  function visitCard(v) {
    var c = el("div", "v"), t = el("div", "t"), b = el("button", "vn", v.v);
    b.title = "Показать всю историю заведения";
    b.onclick = function () { S.ven = v.v; S.q = ""; q.value = ""; ven.value = v.v; render(); window.scrollTo(0, tools.offsetTop - 10); };
    t.appendChild(b);
    if (v.n) t.appendChild(el("span", "tag", "новое"));
    if (v.g) t.appendChild(el("span", "tag g", "контакт с гостями"));
    c.appendChild(t);
    c.appendChild(el("small", "", [v.id, v.dl || longDate(v.d), v.c].filter(Boolean).join(" · ")));
    c.appendChild(el("p", "", v.t));
    if (v.s) { var s = el("p"); s.appendChild(el("small", "", "Полка: " + v.s)); c.appendChild(s); }
    return c;
  }
  function listByDay(list, box) {
    var last = "";
    list.forEach(function (v) { if (v.d !== last) { box.appendChild(el("div", "dh", longDate(v.d) + ", " + WD[pd(v.d).getUTCDay()])); last = v.d; } box.appendChild(visitCard(v)); });
  }
  function summary(card, s, none) {
    if (!s || (!s.headline && !(s.points || []).length)) { card.appendChild(el("p", "empty", none)); return; }
    if (s.headline) card.appendChild(el("p", "lead", s.headline));
    var ul = el("ul"); (s.points || []).forEach(function (p) { ul.appendChild(el("li", "", p)); }); card.appendChild(ul);
  }
  function chips(card, list) {
    var box = el("div", "chips"), real = list.filter(function (v) { return !v.g; }).length, guests = list.length - real, vs = {};
    list.forEach(function (v) { vs[v.v] = 1; });
    box.appendChild(el("span", "chip", pl(real, "проходка", "проходки", "проходок")));
    if (guests) box.appendChild(el("span", "chip", pl(guests, "контакт с гостями", "контакта с гостями", "контактов с гостями")));
    box.appendChild(el("span", "chip", pl(Object.keys(vs).length, "заведение", "заведения", "заведений")));
    card.appendChild(box); return box;
  }
  function stepper(card, keys, cur, labelPrev, labelNext, pick) {
    var i = keys.indexOf(cur), nav = el("div", "nav"), a = el("button", "btn", "← " + labelPrev), b = el("button", "btn", labelNext + " →");
    var before = keys.filter(function (k) { return k < cur; }), after = keys.filter(function (k) { return k > cur; });
    a.disabled = !before.length; b.disabled = !after.length;
    a.onclick = function () { pick(before[before.length - 1]); }; b.onclick = function () { pick(after[0]); };
    nav.appendChild(a); nav.appendChild(b); card.appendChild(nav);
  }

  function renderMain() {
    main.innerHTML = "";
    reset.style.display = S.q || S.ven ? "" : "none";
    var card = el("div", "card"), box = el("div");
    main.appendChild(card); main.appendChild(box);

    if (S.q || S.ven) { // поиск и история заведения — по всем проходкам сразу
      var t = norm(S.q);
      var found = D.visits.filter(function (v) { return (!S.ven || v.v === S.ven) && (!t || norm([v.v, v.c, v.t, v.s, v.id].join(" ")).indexOf(t) >= 0); });
      card.appendChild(el("div", "kick", S.ven ? "История заведения" : "Поиск по всем проходкам"));
      card.appendChild(el("h2", "", S.ven || "«" + S.q + "»"));
      if (found.length) {
        var ch = chips(card, found);
        ch.appendChild(el("span", "chip", found.length > 1 ? "с " + shortDate(found[found.length - 1].d) + " по " + longDate(found[0].d) : longDate(found[0].d)));
        var shelf = S.ven && found.filter(function (v) { return v.s; })[0];
        if (shelf) card.appendChild(el("p", "", "Полка (на " + shortDate(shelf.d) + "): " + shelf.s));
      } else card.appendChild(el("p", "empty", "Ничего не найдено."));
      listByDay(found, box);
      return;
    }

    tabs(card);
    if (S.mode === "day") {
      var list = byDay[S.sel] || [];
      card.appendChild(el("div", "kick", "Итог дня"));
      card.appendChild(el("h2", "", longDate(S.sel) + ", " + WD[pd(S.sel).getUTCDay()]));
      if (list.length) { chips(card, list); summary(card, D.days[S.sel], "Саммари этого дня ещё не собрано."); }
      else card.appendChild(el("p", "empty", "В этот день проходок не было."));
      var up = el("button", "lnk", "Сводка этой недели: " + weekTitle(monday(S.sel)) + " →");
      up.onclick = function () { S.mode = "week"; render(); };
      card.appendChild(up);
      stepper(card, dayKeys, S.sel, "предыдущий день", "следующий день", go);
      list.forEach(function (v) { box.appendChild(visitCard(v)); });
      return;
    }

    var w = monday(S.sel), wl = D.visits.filter(function (v) { return monday(v.d) === w; }), wd = dayKeys.filter(function (d) { return monday(d) === w; });
    card.appendChild(el("div", "kick", "Итог недели"));
    card.appendChild(el("h2", "", weekTitle(w)));
    if (wl.length) {
      chips(card, wl).appendChild(el("span", "chip", pl(wd.length, "день в полях", "дня в полях", "дней в полях")));
      summary(card, D.weeks[w], "Саммари этой недели ещё не собрано.");
      card.appendChild(el("div", "sub", "Дни этой недели — нажми, чтобы открыть итог дня"));
      var ul = el("ul", "dl");
      wd.slice().reverse().forEach(function (d) {
        var li = el("li"), b = el("button");
        b.appendChild(el("b", "", shortDate(d) + ", " + WD[pd(d).getUTCDay()]));
        b.appendChild(document.createTextNode(" · " + pl(byDay[d].length, "проходка", "проходки", "проходок") + (D.days[d] && D.days[d].headline ? " — " + D.days[d].headline : "")));
        b.onclick = function () { S.mode = "day"; go(d); };
        li.appendChild(b); ul.appendChild(li);
      });
      card.appendChild(ul);
    } else card.appendChild(el("p", "empty", "На этой неделе проходок не было."));
    stepper(card, weekKeys, w, "предыдущая неделя", "следующая неделя", go);
    listByDay(wl, box);
  }

  function render() { renderKpi(); renderCal(); renderMain(); }
  render();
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
    env.DB.prepare("CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT, username TEXT, private TEXT, first TEXT, last TEXT, ts INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS feedback (n INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, who TEXT, username TEXT, uid TEXT, chat TEXT, text TEXT, version TEXT, delivered TEXT, status TEXT)"),
    env.DB.prepare("DELETE FROM seen WHERE ts < ?").bind(Date.now() - 3 * 86400000),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS cfg (k TEXT PRIMARY KEY, v TEXT NOT NULL, at INTEGER, who TEXT)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS log (n INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, uid TEXT, chat TEXT, dir TEXT, kind TEXT, text TEXT)"),
    env.DB.prepare("DELETE FROM log WHERE ts < ?").bind(Date.now() - 90 * 86400000),
  ]);
  for (const id of PURGE_IDS) {
    if (await kvGet(env, "purged:" + id)) continue;
    await env.DB.batch([
      env.DB.prepare("DELETE FROM visits WHERE uid = ?").bind(id),
      env.DB.prepare("DELETE FROM kv WHERE k LIKE ? AND k NOT LIKE 'purged:%'").bind("%:" + id),
    ]);
    await kvPut(env, "purged:" + id, "1");
  }
  dbReady = true;
}

// ---------- Пульт: настройки и журнал ----------
// Пульт (pult.vektorsigma.am) подключён к этой же базе. Настройки, поменянные в пульте, лежат в таблице cfg
// и главнее переменных из wrangler.toml; исходные значения бот кладёт в kv «cfg:defaults», чтобы пульт их показал.
// Журнал переписки — таблица log, хранится 90 дней. Секреты (BOT_TOKEN, OPENAI_KEY, WEBHOOK_SECRET) через пульт не меняются.
const CFG_KEYS = ["ALLOWED_IDS", "ADMIN_IDS", "AMBASSADOR_ID", "REPORT_IDS", "AMBASSADOR_NAME", "AMBASSADOR_NAME_DAT", "REPORT_TITLE",
  "REPORT_FILE_PREFIX", "REPORT_BRANDS", "BRANDS", "OPENAI_MODEL", "WHISPER_HINT", "EXTRA_PROMPT", "DEV_ID"];
let cfgSnap = "";
async function withCfg(env) {
  try {
    await initDb(env);
    const vals = {};
    for (const k of CFG_KEYS) vals[k] = env[k] == null ? "" : String(env[k]);
    const snap = JSON.stringify({ version: CODE_VERSION, vals });
    if (snap !== cfgSnap) { await kvPut(env, "cfg:defaults", snap); cfgSnap = snap; }
    const rows = await env.DB.prepare("SELECT k, v FROM cfg").all();
    const over = {};
    for (const r of rows.results || []) if (CFG_KEYS.includes(r.k)) over[r.k] = r.v;
    return Object.keys(over).length ? { ...env, ...over } : env;
  } catch (err) {
    console.error("cfg error", err && err.stack ? err.stack : err);
    return env; // база недоступна — работаем на переменных из wrangler.toml
  }
}
function msgKind(msg) {
  if (msg.voice || msg.audio || msg.video_note) return "голосовое " + ((msg.voice || msg.audio || msg.video_note).duration || 0) + " с";
  return msg.photo ? "картинка" : msg.document ? "файл" : msg.video || msg.animation ? "видео" : msg.sticker ? "стикер" : "text";
}
async function logMsg(env, uid, chat, dir, kind, text) {
  try {
    await env.DB.prepare("INSERT INTO log (ts, uid, chat, dir, kind, text) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(Date.now(), String(uid || ""), String(chat || ""), dir, kind, String(text || "").slice(0, 4000)).run();
  } catch (err) {
    console.error("log error", err && err.message);
  }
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
  st.rev = (st.rev || 0) + 1;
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
  if (method === "sendMessage" || method === "editMessageText") {
    await logMsg(env, "", body.chat_id, "out", method === "sendMessage" ? "text" : "правка",
      (data.ok ? "" : "ошибка Telegram: " + (data.description || res.status) + "\n") + String(body.text || "").replace(/<[^>]+>/g, ""));
  }
  return data;
}

async function send(env, chatId, text, replyTo, markup) {
  let last = null;
  const parts = splitText(String(text || "").trim() || "(пусто)", TG_LIMIT);
  for (let i = 0; i < parts.length; i++) {
    const body = { chat_id: chatId, text: parts[i] };
    if (markup && i === parts.length - 1) body.reply_markup = markup;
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
      { command: "report", description: "Все отчёты" },
      { command: "html", description: "HTML-отчёт" },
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
