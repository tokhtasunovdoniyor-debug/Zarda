// Server-only: "your order has arrived" notifications for orders taken in the manager's DMs (@zarda_shop).
//
// How it works (all through the order bot, TELEGRAM_BOT_TOKEN):
//   1. In the order chat the manager writes  /zakaz Азиз, куртка zr-101 M, +998 90 123 45 67
//      → the bot saves order №1001 and gives a link for the customer (t.me/<bot>?start=o1001_<code>).
//   2. The manager sends the link to the customer; the customer opens it and presses Start once.
//   3. When the goods arrive: button «📦 Прибыл» under the order (or /pribyl 1001 1002 …)
//      → the bot writes to the customer by itself. If the customer connects later, they get the news right away.
//
// Redis keys:
//   zarda:ord:seq        counter (order numbers start at 1001)
//   zarda:ord:<n>        JSON order, kept 180 days
//   zarda:ord:list       sorted set of order numbers by creation time (for /zakazy)
import { redis, tg } from './tgstore.js';

const TTL = 180 * 86400;
const MANAGER = 'zarda_shop';
const CHANNEL = 'www_zara_shop_uz';

// ---- texts the customer sees (edit here) ----------------------------------------
const TXT = {
  invite: (n, link) => `Здравствуйте! Ваш заказ №${n} принят ✅\n\nЧтобы бот сразу сообщил вам, когда заказ прибудет, откройте ссылку и нажмите «Запустить» (Start):\n${link}`,
  linked: (n) => `Спасибо! Заказ №${n} закреплён за вами ✅\n\nКак только он прибудет, я сразу напишу сюда 📦\nВопросы по заказу: @${MANAGER}`,
  arrived: (n) => `📦 Ваш заказ №${n} прибыл!\n\nМенеджер @${MANAGER} свяжется с вами, чтобы согласовать доставку. Если удобнее — напишите ему сами.\n\nСпасибо, что выбрали ZARDA!`,
  badLink: `Ссылка устарела или уже использована. Напишите менеджеру: @${MANAGER}`,
  hello: `Здравствуйте! Это бот уведомлений ZARDA: он сообщает, когда ваш заказ прибыл.\n\nОформить заказ или задать вопрос: @${MANAGER}\nНовинки: t.me/${CHANNEL}`,
};

export const ORDERS_HELP = 'Уведомления клиентам о прибытии заказа:\n'
  + '/zakaz <имя, товар, телефон> — записать заказ и получить ссылку для клиента\n'
  + '/pribyl 1001 1002 — заказ прибыл, бот напишет клиентам (или кнопка «📦 Прибыл»)\n'
  + '/zakazy — последние заказы и статусы';

const CMD_NEW = ['/zakaz', '/заказ', '/new'];
const CMD_ARRIVED = ['/pribyl', '/прибыл', '/arrived'];
const CMD_LIST = ['/zakazy', '/заказы', '/orders'];
export const isOrderCommand = (cmd) => [...CMD_NEW, ...CMD_ARRIVED, ...CMD_LIST].includes(cmd);

const key = (n) => `zarda:ord:${n}`;
const when = (ms) => new Date(ms).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, max);

async function getOrder(n) {
  if (!/^\d{1,7}$/.test(String(n))) return null;
  const [raw] = await redis([['GET', key(n)]]);
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}
const saveOrder = (o) => redis([['SET', key(o.n), JSON.stringify(o), 'EX', String(TTL)]]);

let botName = null;
async function botUsername(token) {
  if (!botName) { const me = await tg(token, 'getMe'); botName = me.ok ? me.result.username : null; }
  return botName;
}
const startLink = (bot, o) => `https://t.me/${bot}?start=o${o.n}_${o.code}`;

function randomCode() {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789';
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => abc[b % abc.length]).join('');
}

// ---- the order card in the manager chat --------------------------------------------
function cardText(o) {
  const client = o.chat ? `✅ подключён${o.username ? ` (@${o.username})` : ''}` : '⏳ ещё не открыл ссылку';
  const status = o.notifiedAt ? `📦 Прибыл — клиент уведомлён ${when(o.notifiedAt)}`
    : o.arrivedAt && o.chat ? `📦 Прибыл ${when(o.arrivedAt)} — ❌ не доставлено: ${o.error || 'ошибка Telegram'}`
      : o.arrivedAt ? `📦 Прибыл ${when(o.arrivedAt)} — сообщу клиенту, как только он откроет ссылку`
        : '🕓 Ждём прибытия';
  return `📝 Заказ №${o.n} · ${when(o.created)}\n${o.note}\n\nКлиент: ${client}\nСтатус: ${status}`;
}
function cardKb(o) {
  if (o.notifiedAt) return { inline_keyboard: [] };
  // After a failed send (customer connected) the button becomes «try again».
  const arrive = !o.arrivedAt ? [{ text: '📦 Прибыл', callback_data: `arr:${o.n}` }]
    : o.chat ? [{ text: '🔁 Отправить ещё раз', callback_data: `arr:${o.n}` }] : [];
  return { inline_keyboard: [[...arrive, { text: '🗑 Удалить', callback_data: `del:${o.n}` }]] };
}
async function refreshCard(token, o) {
  if (!o.cardChat || !o.cardMsg) return;
  await tg(token, 'editMessageText', { chat_id: o.cardChat, message_id: o.cardMsg, text: cardText(o), reply_markup: cardKb(o), disable_web_page_preview: true });
}

// ---- notify ---------------------------------------------------------------------------
/** Marks order n as arrived and messages the customer if connected. Returns a short status line. */
async function markArrived(token, n) {
  const [lock] = await redis([['SET', `zarda:ord:lock:${n}`, '1', 'NX', 'EX', '30']]);
  if (lock !== 'OK') return `№${n}: уже отправляется`;
  try {
    const o = await getOrder(n);
    if (!o) return `№${n}: не найден`;
    if (o.notifiedAt) return `№${n}: клиент уже уведомлён ${when(o.notifiedAt)}`;
    o.arrivedAt = o.arrivedAt || Date.now();
    let line;
    if (!o.chat) {
      line = `№${n}: ⏳ клиент ещё не открыл ссылку — сообщу ему, как только откроет. Можно написать ему вручную.`;
    } else {
      const r = await tg(token, 'sendMessage', { chat_id: o.chat, text: TXT.arrived(o.n) });
      if (r.ok) { o.notifiedAt = Date.now(); o.error = null; line = `№${n}: ✅ клиент уведомлён`; }
      else if (r.error_code === 403) { o.error = 'клиент заблокировал бота, напишите ему вручную'; line = `№${n}: ❌ ${o.error}`; }
      else { o.error = r.description || 'ошибка Telegram'; line = `№${n}: ❌ не удалось отправить (${o.error}), попробуйте ещё раз`; }
    }
    await saveOrder(o);
    await refreshCard(token, o);
    return line;
  } finally {
    await redis([['DEL', `zarda:ord:lock:${n}`]]);
  }
}

// ---- manager commands (order chat) ------------------------------------------------------
export async function handleOrderCommand(token, chatId, cmd, argText) {
  const reply = (text, extra = {}) => tg(token, 'sendMessage', { chat_id: chatId, text, disable_web_page_preview: true, ...extra });

  if (CMD_NEW.includes(cmd)) {
    const note = clean(argText, 500);
    if (!note) return reply('Напишите заказ после команды, например:\n/zakaz Азиз, куртка zr-101 M чёрная, +998 90 123 45 67');
    const bot = await botUsername(token);
    if (!bot) return reply('Не получилось узнать имя бота, попробуйте ещё раз.');
    const [seq] = await redis([['INCR', 'zarda:ord:seq']]);
    const o = { n: 1000 + Number(seq), code: randomCode(), note, created: Date.now(), chat: null, username: null, arrivedAt: null, notifiedAt: null, cardChat: chatId, cardMsg: null };
    const card = await reply(cardText(o), { reply_markup: cardKb(o) });
    o.cardMsg = card.result?.message_id || null;
    await saveOrder(o);
    await redis([['ZADD', 'zarda:ord:list', String(o.created), String(o.n)], ['ZREMRANGEBYRANK', 'zarda:ord:list', '0', '-301']]);
    const link = startLink(bot, o);
    const invite = TXT.invite(o.n, link);
    const share = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(invite.replace(`\n${link}`, ''))}`;
    return reply(`Отправьте клиенту это сообщение (кнопка ниже или скопируйте текст):\n\n${invite}`, { reply_markup: { inline_keyboard: [[{ text: '📤 Отправить клиенту', url: share }]] } });
  }

  if (CMD_ARRIVED.includes(cmd)) {
    const nums = [...new Set(String(argText).match(/\d{4,7}/g) || [])].slice(0, 50);
    if (!nums.length) return reply('Напишите номера заказов, например: /pribyl 1001 1002\nИли нажмите «📦 Прибыл» под заказом.');
    const lines = [];
    for (const n of nums) lines.push(await markArrived(token, n));
    return reply(lines.join('\n'));
  }

  if (CMD_LIST.includes(cmd)) {
    const [ids] = await redis([['ZREVRANGE', 'zarda:ord:list', '0', '19']]);
    if (!ids?.length) return reply('Заказов пока нет. Записать: /zakaz <имя, товар, телефон>');
    const raws = await redis(ids.map((n) => ['GET', key(n)]));
    const rows = raws.map((r) => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean).map((o) => {
      const st = o.notifiedAt ? '📦✅' : o.arrivedAt ? '📦⏳' : o.chat ? '🕓✅' : '🕓⏳';
      return `${st} №${o.n} — ${o.note.slice(0, 60)}`;
    });
    return reply(`Последние заказы:\n\n${rows.join('\n')}\n\n🕓 ждём · 📦 прибыл · ✅ клиент подключён · ⏳ не открыл ссылку`);
  }
  return null;
}

// ---- buttons under order cards ------------------------------------------------------------
export async function handleOrderCallback(token, q) {
  const [kind, n] = String(q.data || '').split(':');
  const toast = (text = '', alert = false) => tg(token, 'answerCallbackQuery', { callback_query_id: q.id, text, show_alert: alert });
  if (kind === 'arr') {
    const line = await markArrived(token, n);
    return toast(line.replace(/^№\d+: /, ''), !line.includes('✅'));
  }
  const o = await getOrder(n);
  if (!o) return toast('Заказ не найден', true);
  if (kind === 'del') {
    // Ask first: the buttons switch to «Да, удалить» / «Отмена».
    await toast();
    return tg(token, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: { inline_keyboard: [[{ text: '❌ Да, удалить', callback_data: `delok:${o.n}` }, { text: 'Отмена', callback_data: `keep:${o.n}` }]] } });
  }
  if (kind === 'keep') { await toast(); return refreshCard(token, o); }
  if (kind === 'delok') {
    await redis([['DEL', key(o.n)], ['ZREM', 'zarda:ord:list', String(o.n)]]);
    await toast('Удалено');
    return tg(token, 'editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text: `🗑 Заказ №${o.n} удалён.\n${o.note}` });
  }
  return toast();
}
export const isOrderCallback = (data) => /^(arr|del|delok|keep):\d+$/.test(String(data || ''));

// ---- customer side (private chat with the bot) ----------------------------------------------
export async function handleCustomerMessage(token, msg) {
  const chat = msg.chat.id;
  const say = (text) => tg(token, 'sendMessage', { chat_id: chat, text, disable_web_page_preview: true });
  const m = String(msg.text || '').trim().match(/^\/start\s+o(\d{4,7})_([a-z0-9]{8})$/i);
  if (!m) {
    // Answer a stranger at most once an hour, so the bot never spams anyone.
    const [first] = await redis([['SET', `zarda:ord:hello:${chat}`, '1', 'NX', 'EX', '3600']]);
    return first === 'OK' ? say(TXT.hello) : null;
  }
  const o = await getOrder(m[1]);
  if (!o || o.code !== m[2].toLowerCase() || (o.chat && o.chat !== chat)) return say(TXT.badLink);
  const firstTime = !o.chat;
  o.chat = chat;
  o.username = msg.from?.username || null;
  if (o.arrivedAt && !o.notifiedAt) {
    // Goods already arrived before the customer connected: tell them right away.
    const r = await say(TXT.arrived(o.n));
    if (r.ok) { o.notifiedAt = Date.now(); o.error = null; }
  } else {
    await say(o.notifiedAt ? TXT.arrived(o.n) : TXT.linked(o.n));
  }
  await saveOrder(o);
  await refreshCard(token, o);
  if (firstTime && o.cardChat) {
    await tg(token, 'sendMessage', { chat_id: o.cardChat, text: `✅ Клиент открыл ссылку заказа №${o.n}${o.username ? ` (@${o.username})` : ''}${o.notifiedAt ? ' и сразу получил сообщение о прибытии' : ''}.`, ...(o.cardMsg ? { reply_parameters: { message_id: o.cardMsg, allow_sending_without_reply: true } } : {}) });
  }
  return null;
}
