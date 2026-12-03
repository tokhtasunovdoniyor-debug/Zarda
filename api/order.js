// POST /api/order — validates an order, recalculates the total from data/products.js,
// assigns an order ID and sends it to Telegram.
// GET /api/order?id=…&t=… — order status for the customer (lib/siteorders.js; the owner changes it in Telegram or /admin).
//
// Required environment variables (Vercel → Project → Settings → Environment Variables):
//   TELEGRAM_BOT_TOKEN  — from @BotFather. Never put it in browser code or Git.
//   TELEGRAM_CHAT_ID    — chat that receives orders.
import { STORE, loadDynamicProducts } from '../data/products.js';
import { validateCustomer, validateItems, cleanText, formatPhone } from '../lib/validate.js';
import { saveOrder, deleteOrder, attachMessage, sendOrderMessage, statusUrl, newToken, getOrder, checkToken, publicView, lookup, validId } from '../lib/siteorders.js';
import { storeReady } from '../lib/tgstore.js';

const MAX_BODY = 20_000;
const RATE = { windowMs: 10 * 60_000, max: 5 };
const DEDUPE_MS = 15 * 60_000;

// Best-effort, per-instance memory. Serverless instances do not share it, so this limits
// bursts and double-clicks but is not a hard guarantee (see README for a shared store).
const hits = new Map();   // ip -> [timestamps]
const seen = new Map();   // idempotency key -> { orderId, at }

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown');
}

function rateLimited(ip, now) {
  const list = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);
  if (list.length >= RATE.max) { hits.set(ip, list); return true; }
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.some((t) => now - t < RATE.windowMs)) hits.delete(k);
  return false;
}

function newOrderId(now) {
  const d = new Date(now + 5 * 3600_000); // Asia/Tashkent (UTC+5, no DST)
  const ymd = d.toISOString().slice(2, 10).replace(/-/g, '');
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(5)); // Web Crypto, Node 20+
  const rnd = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
  return `ZR-${ymd}-${rnd}`;
}

const fmt = (n) => new Intl.NumberFormat('ru-RU').format(n).replace(/ /g, ' ');

function buildMessage(orderId, customer, lines, total, now, lang = 'ru') {
  const when = new Date(now).toLocaleString('ru-RU', { timeZone: 'Asia/Tashkent', dateStyle: 'short', timeStyle: 'short' });
  const demo = STORE.demo || lines.some((l) => l.sample);
  const items = lines.map((l, i) => `${i + 1}. ${l.name}\n   Арт. ${l.id} · Размер ${l.size} · ${l.color}\n   ${l.qty} × ${fmt(l.price)} = ${fmt(l.total)} сум${/^tg\d+/.test(l.id) ? `\n   Пост: https://t.me/${STORE.channel}/${l.id.slice(2).split('-')[0]}` : ''}`).join('\n');
  const text = [
    `${demo ? '[DEMO] ' : ''}🛍 ZARDA.SHOP — НОВЫЙ ЗАКАЗ`,
    `№ ${orderId}`,
    `🕒 ${when} (Ташкент)`,
    '',
    items,
    '',
    `ИТОГО: ${fmt(total)} сум (без доставки)`,
    '',
    `👤 ${customer.name}`,
    `📞 ${formatPhone(customer.phone)}`,
    `🏙 ${customer.city}`,
    `📍 ${customer.address}`,
    `💬 ${customer.comment || '—'}`,
    `🌐 Язык сайта: ${lang === 'uz' ? 'узбекский' : 'русский'}`,
    '',
    'Оплата: после подтверждения менеджером',
  ].join('\n');
  return text.length > 4000 ? text.slice(0, 3990) + '\n…' : text;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // GET /api/order?id=ZR-…&t=<token>  (or &p=<last 4 digits of the phone>) — order status for the customer.
  if (req.method === 'GET') {
    if (!storeReady()) return res.status(503).json({ ok: false, error: 'unavailable' });
    const id = String(req.query?.id || '').trim().toUpperCase();
    if (!validId(id)) return res.status(404).json({ ok: false, error: 'notfound' });
    if (req.query?.t) {
      const o = await getOrder(id);
      if (!checkToken(o, String(req.query.t))) return res.status(404).json({ ok: false, error: 'notfound' });
      return res.status(200).json({ ok: true, order: publicView(o) });
    }
    const r = await lookup(id, String(req.query?.p || ''), clientIp(req));
    if (r.error) return res.status(r.error === 'rate' ? 429 : 404).json({ ok: false, error: r.error });
    return res.status(200).json({ ok: true, order: publicView(r.order), token: r.order.token });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  }

  // Reject cross-site browser submissions.
  const origin = req.headers.origin;
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  if (origin) {
    let oh = '';
    try { oh = new URL(origin).host; } catch { /* invalid */ }
    if (oh !== host) return res.status(403).json({ ok: false, error: 'Forbidden' });
  }

  if (!String(req.headers['content-type'] || '').includes('application/json')) {
    return res.status(415).json({ ok: false, error: 'Expected JSON' });
  }

  let body = req.body;
  try { if (typeof body === 'string') body = JSON.parse(body); } catch { body = null; }
  if (!body || typeof body !== 'object' || JSON.stringify(body).length > MAX_BODY) {
    return res.status(400).json({ ok: false, error: 'Некорректный запрос' });
  }

  // Honeypot: real customers never fill this hidden field.
  if (body.website) return res.status(200).json({ ok: true, orderId: newOrderId(Date.now()) });

  const now = Date.now();
  const ip = clientIp(req);

  // Idempotency: the same checkout attempt returns the same order ID without resending.
  const key = cleanText(body.idempotencyKey, 64);
  for (const [k, v] of seen) if (now - v.at > DEDUPE_MS) seen.delete(k);
  if (key && seen.has(key)) return res.status(200).json({ ok: true, orderId: seen.get(key).orderId, statusToken: seen.get(key).statusToken || null, duplicate: true });

  // Backward compatibility: the previous storefront sent only `address` (city inside it).
  const rawCustomer = { ...(body.customer || {}) };
  if (!rawCustomer.city && rawCustomer.address) rawCustomer.city = 'Не указан';

  const c = validateCustomer(rawCustomer);
  if (!c.ok) return res.status(422).json({ ok: false, error: 'Проверьте данные покупателя', fields: c.errors });

  await loadDynamicProducts(); // include products synced from the Telegram channel
  const items = validateItems(body.items);
  if (!items.ok) return res.status(422).json({ ok: false, error: items.error });

  // Counted only for valid orders, so a customer correcting typos is not locked out.
  if (rateLimited(ip, now)) {
    res.setHeader('Retry-After', String(RATE.windowMs / 1000));
    return res.status(429).json({ ok: false, error: 'Слишком много заказов подряд. Попробуйте позже или напишите нам в Telegram.' });
  }

  const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error('Order rejected: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not configured');
    return res.status(503).json({ ok: false, error: 'Приём заказов временно недоступен. Напишите нам в Telegram.' });
  }

  const orderId = newOrderId(now);
  const lang = body.lang === 'uz' ? 'uz' : 'ru';
  // Save the order for the status page first; an order is never lost if the database is down.
  let saved = null;
  if (storeReady()) {
    try { saved = await saveOrder({ id: orderId, token: newToken(), customer: c.value, lines: items.lines, total: items.total, lang, now }); }
    catch (e) { console.error('order save failed:', e.message); }
  }
  let text = buildMessage(orderId, c.value, items.lines, items.total, now, lang);
  if (saved) text += `\n\n🔗 Статус заказа (ссылка для клиента):\n${statusUrl(saved)}\nСтатус меняется кнопками ниже или на zarda.shop/admin#orders`;
  const messageId = await sendOrderMessage(TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, text, saved);
  if (!messageId) {
    if (saved) await deleteOrder(orderId).catch(() => {});
    return res.status(502).json({ ok: false, error: 'Не удалось отправить заказ. Попробуйте ещё раз или напишите нам в Telegram.' });
  }
  if (saved) await attachMessage(orderId, messageId).catch(() => {});

  if (key) seen.set(key, { orderId, statusToken: saved?.token || null, at: now });
  return res.status(200).json({ ok: true, orderId, total: items.total, currency: 'UZS', statusToken: saved?.token || null });
}
