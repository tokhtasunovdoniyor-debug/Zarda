// Server-only: status of orders placed on the site (checkout → api/order.js).
//
//   • api/order.js saves every order here with a secret token and puts a status link into the Telegram message.
//   • The customer opens zarda.shop/order?id=ZR-…&t=<token> (link shown after checkout, also remembered in the browser)
//     or finds the order by number + last 4 digits of the phone.
//   • The owner changes the status: buttons under the order in the Telegram order chat (callback «so:<id>:<status>»)
//     or the «Заказы» tab at zarda.shop/admin (api/ig.js → action orders / order_status).
//
// Redis: zarda:so:o:<ID> (JSON, kept ~400 days), zarda:so:list (sorted set by time), zarda:so:rl:<ip> (lookup limit).
import { redis, tg } from './tgstore.js';

const SITE = 'https://zarda.shop';
const TTL = 400 * 86400;
const KEY = (id) => `zarda:so:o:${id}`;
const LIST = 'zarda:so:list';

// Order of steps the customer sees. Edit texts here.
export const SO_STATUSES = [
  { id: 'new', emoji: '🆕', ru: 'Принят', uz: 'Qabul qilindi',
    ruText: 'Мы получили заказ. Менеджер свяжется с вами, чтобы подтвердить размер, доставку и оплату.',
    uzText: 'Buyurtmangizni oldik. Menejer oʻlcham, yetkazib berish va toʻlovni tasdiqlash uchun siz bilan bogʻlanadi.' },
  { id: 'confirmed', emoji: '✅', ru: 'Подтверждён', uz: 'Tasdiqlandi',
    ruText: 'Менеджер подтвердил заказ.',
    uzText: 'Menejer buyurtmani tasdiqladi.' },
  { id: 'making', emoji: '🧵', ru: 'Готовится', uz: 'Tayyorlanmoqda',
    ruText: 'Заказ выполняется — обычно это 5–7 рабочих дней.',
    uzText: 'Buyurtma bajarilmoqda — odatda 5–7 ish kuni.' },
  { id: 'shipped', emoji: '🚚', ru: 'Отправлен', uz: 'Yuborildi',
    ruText: 'Заказ передан в доставку: по Ташкенту — курьером, в области — почтой.',
    uzText: 'Buyurtma yetkazib berishga topshirildi: Toshkent boʻylab — kuryer, viloyatlarga — pochta orqali.' },
  { id: 'delivered', emoji: '📦', ru: 'Доставлен', uz: 'Yetkazildi',
    ruText: 'Заказ доставлен. Спасибо, что выбрали MAVIEN!',
    uzText: 'Buyurtma yetkazildi. MAVIENni tanlaganingiz uchun rahmat!' },
  { id: 'cancelled', emoji: '✖️', ru: 'Отменён', uz: 'Bekor qilindi',
    ruText: 'Заказ отменён. Если это ошибка — напишите менеджеру @zarda_shop.',
    uzText: 'Buyurtma bekor qilindi. Agar bu xato boʻlsa — menejerga yozing: @zarda_shop.' },
];
const BY_ID = Object.fromEntries(SO_STATUSES.map((s) => [s.id, s]));
export const isStatus = (s) => !!BY_ID[s];
export const statusLabel = (s) => (BY_ID[s] ? `${BY_ID[s].emoji} ${BY_ID[s].ru}` : s);

const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
export const validId = (id) => /^ZR-\d{6}-[A-Z2-9]{5}$/.test(String(id || ''));

export function newToken() {
  return Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(12))).toString('base64url');
}

export const statusUrl = (o) => `${SITE}/order?id=${encodeURIComponent(o.id)}&t=${encodeURIComponent(o.token)}`;

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

/** Saves a new order (status «new»). */
export async function saveOrder({ id, token, customer, lines, total, lang, now }) {
  const order = {
    id, token, status: 'new', createdAt: now, updatedAt: now, lang: lang === 'uz' ? 'uz' : 'ru',
    history: [{ s: 'new', at: now, by: 'site' }],
    items: lines.map((l) => ({ id: l.id, name: l.name, size: l.size, color: l.color, qty: l.qty, price: l.price, total: l.total })),
    total,
    customer: { name: customer.name, phone: customer.phone, city: customer.city, address: customer.address, comment: customer.comment || '' },
    note: '',
    tgMsg: null,
  };
  await redis([['SET', KEY(id), JSON.stringify(order), 'EX', String(TTL)], ['ZADD', LIST, String(now), id]]);
  return order;
}

export async function getOrder(id) {
  if (!validId(id)) return null;
  const [v] = await redis([['GET', KEY(id)]]);
  return json(v);
}

async function putOrder(o) {
  await redis([['SET', KEY(o.id), JSON.stringify(o), 'KEEPTTL']]);
}

export async function deleteOrder(id) {
  await redis([['DEL', KEY(id)], ['ZREM', LIST, id]]);
}

export async function attachMessage(id, messageId) {
  const o = await getOrder(id);
  if (!o) return;
  o.tgMsg = messageId;
  await putOrder(o);
}

/** Changes the status (and/or the note for the customer). Returns the updated order. */
export async function setStatus(id, status, { note, by = 'panel', token } = {}) {
  const o = await getOrder(id);
  if (!o) throw new Error('заказ не найден');
  const now = Date.now();
  if (status && status !== o.status) {
    if (!isStatus(status)) throw new Error('неизвестный статус');
    o.status = status;
    o.history.push({ s: status, at: now, by });
    o.updatedAt = now;
  }
  if (typeof note === 'string') { o.note = note.replace(/\s+$/g, '').slice(0, 500); o.updatedAt = now; }
  await putOrder(o);
  // Keep the buttons under the Telegram message in sync.
  const bot = token || process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (bot && chat && o.tgMsg) await tg(bot, 'editMessageReplyMarkup', { chat_id: chat, message_id: o.tgMsg, reply_markup: keyboard(o) }).catch(() => {});
  return o;
}

/** What the customer may see: no phone, no address. */
export function publicView(o) {
  return {
    id: o.id,
    status: o.status,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    history: o.history.map((h) => ({ s: h.s, at: h.at })),
    items: o.items.map(({ id, name, size, color, qty, total }) => ({ id, name, size, color, qty, total })),
    total: o.total,
    city: o.customer?.city || '',
    note: o.note || '',
    statuses: SO_STATUSES.map(({ id, emoji, ru, uz, ruText, uzText }) => ({ id, emoji, ru, uz, ruText, uzText })),
  };
}

/** Customer lookup without the link: order number + last 4 digits of the phone. Limited per IP. */
export async function lookup(id, last4, ip) {
  const [n] = await redis([['INCR', `zarda:so:rl:${ip}`], ['EXPIRE', `zarda:so:rl:${ip}`, '900']]);
  if (n > 12) return { error: 'rate' };
  const o = await getOrder(id);
  const digits = String(o?.customer?.phone || '').replace(/\D/g, '');
  if (!o || !/^\d{4}$/.test(String(last4)) || !safeEqual(digits.slice(-4), String(last4))) return { error: 'notfound' };
  return { order: o };
}

export const checkToken = (o, t) => !!o && !!t && safeEqual(o.token, t);

export async function listOrders(limit = 150) {
  const [ids] = await redis([['ZREVRANGE', LIST, '0', String(limit - 1)]]);
  if (!ids?.length) return [];
  const rows = await redis(ids.map((id) => ['GET', KEY(id)]));
  return rows.map(json).filter(Boolean);
}

// ---- Telegram ---------------------------------------------------------------------
export function keyboard(o) {
  const btn = (s) => ({ text: `${o.status === s.id ? '● ' : ''}${s.emoji} ${s.ru}`, callback_data: `so:${o.id}:${s.id}` });
  return { inline_keyboard: [SO_STATUSES.slice(0, 3).map(btn), SO_STATUSES.slice(3).map(btn)] };
}

/** Sends the order message to the order chat (with status buttons when the order is saved). Returns message_id or 0. */
export async function sendOrderMessage(token, chatId, text, order) {
  const body = { chat_id: chatId, text, disable_web_page_preview: true };
  if (order) body.reply_markup = keyboard(order);
  const r = await tg(token, 'sendMessage', body);
  if (!r.ok) console.error('Telegram sendMessage failed:', r.description || 'no description');
  return r.ok ? r.result?.message_id || 1 : 0;
}

export const isStatusCallback = (data) => /^so:ZR-\d{6}-[A-Z2-9]{5}:[a-z]+$/.test(String(data || ''));

/** Button under the order message in the order chat. */
export async function handleStatusCallback(token, q) {
  const [, id, status] = String(q.data).split(':');
  let text;
  try {
    const o = await setStatus(id, status, { by: `telegram${q.from?.username ? ` @${q.from.username}` : ''}`, token });
    if (!o.tgMsg && q.message?.message_id) await attachMessage(id, q.message.message_id);
    if (!o.tgMsg) await tg(token, 'editMessageReplyMarkup', { chat_id: q.message.chat.id, message_id: q.message.message_id, reply_markup: keyboard(o) });
    text = `Статус ${id}: ${statusLabel(status)}`;
  } catch (e) {
    text = `Не получилось: ${e.message}`;
  }
  await tg(token, 'answerCallbackQuery', { callback_query_id: q.id, text, show_alert: false });
}
