// POST /api/telegram — Telegram webhook for the order bot.
// • New / edited posts in the channel → stored, they appear on the site as products (see lib/tgstore.js).
// • Commands from the order chat (TELEGRAM_CHAT_ID) manage synced products:
//     /list (/список)          last synced products and their ids
//     /hide 812 (/скрыть)      hide all products of post 812 (or a single id like tg812-2)
//     /show 812 (/показать)    show them again
//     /ig                      Instagram status;  /ig 812 — prepare a post for post 812 and send it for confirmation
//     /ig off | /ig on         auto mode off / on (lib/igposts.js; panel: zarda.shop/admin)
//     /zakaz, /pribyl, /zakazy order arrival notifications for customers (see lib/arrivals.js)
// • Private chats with customers: /start o1001_<code> links a customer to an order (lib/arrivals.js).
// • Buttons «✅ Подтвердить / ❌ Отклонить / ⏰ Позже» under Instagram drafts (callback_query igp:*).
// • Status buttons under site orders (callback_query so:<id>:<status>, lib/siteorders.js).
// Instagram never gets a post without confirmation (or auto mode with confirmation switched off by the owner).
// The request must carry the secret header set by /api/tg-setup.
import { CHANNEL, SYNC_FROM_MESSAGE_ID, storeReady, savePost, loadDynamic, setHidden, webhookSecret, tg, redis } from '../lib/tgstore.js';
import { isStatusCallback, handleStatusCallback } from '../lib/siteorders.js';
import { isOrderCommand, handleOrderCommand, isOrderCallback, handleOrderCallback, handleCustomerMessage, ORDERS_HELP } from '../lib/arrivals.js';
import { afterResponse } from '../lib/instagram.js';
import { handleCallback, createDraft, sendForApproval, notifyChat } from '../lib/igposts.js';
import { getSettings, saveSettings, allPosts, log, STATUS, P, fmtLocal } from '../lib/igstore.js';
import { igAuth } from '../lib/igapi.js';

const fmt = (n) => new Intl.NumberFormat('ru-RU').format(n).replace(/ /g, ' ');

function idsFor(arg, products) {
  const a = String(arg || '').trim().replace(/^https?:\/\/t\.me\/[^/]+\//, '');
  if (!a) return [];
  if (/^\d+$/.test(a)) return products.filter((p) => p.id === `tg${a}` || p.id.startsWith(`tg${a}-`)).map((p) => p.id);
  return products.filter((p) => p.id === a.toLowerCase()).map((p) => p.id);
}

async function handleCommand(token, chatId, text) {
  const [cmdRaw, ...rest] = text.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@\w+$/, '');
  const reply = (t) => tg(token, 'sendMessage', { chat_id: chatId, text: t, disable_web_page_preview: true });
  const help = 'Товары из канала появляются на сайте сами (пост с ценой и фото).\n\n'
    + '/list — последние товары и их номера\n/hide 812 — скрыть товары поста 812 (или номер вида tg812-2)\n/show 812 — снова показать\n\n'
    + 'Instagram (публикация только после подтверждения):\n/ig — статус\n/ig 812 — подготовить пост по посту канала 812\n/ig off — выключить автопланирование, /ig on — включить\nПанель: https://zarda.shop/admin\n\n'
    + ORDERS_HELP;
  if (['/start', '/help', '/помощь'].includes(cmd)) return reply(help);
  if (cmd === '/ig' || cmd === '/инста') return handleInstagram(token, reply, rest);
  if (isOrderCommand(cmd)) {
    if (!storeReady()) return reply('База ещё не подключена.');
    return handleOrderCommand(token, chatId, cmd, text.trim().slice(cmdRaw.length));
  }
  if (!['/list', '/список', '/hide', '/скрыть', '/show', '/показать'].includes(cmd)) return null;
  if (!storeReady()) return reply('База товаров ещё не подключена.');
  const products = await loadDynamic();
  if (cmd === '/list' || cmd === '/список') {
    if (!products.length) return reply('Пока нет товаров из канала.');
    return reply(products.slice(0, 25).map((p) => `${p.id} — ${p.name} — ${fmt(p.price)} сум${p.available ? '' : ' (скрыт)'}`).join('\n'));
  }
  const hide = cmd === '/hide' || cmd === '/скрыть';
  const ids = rest.flatMap((a) => idsFor(a, products));
  if (!ids.length) return reply(`Не нашёл товары по «${rest.join(' ') || '…'}». Напишите номер поста, например: ${hide ? '/hide' : '/show'} 812`);
  await setHidden(ids, hide);
  return reply(`${hide ? 'Скрыто' : 'Снова показано'} на сайте: ${ids.join(', ')}`);
}

async function handleInstagram(token, reply, args) {
  if (!storeReady()) return reply('База ещё не подключена.');
  const a = (args[0] || '').toLowerCase();
  if (a === 'off' || a === 'стоп' || a === 'on' || a === 'старт') {
    const on = a === 'on' || a === 'старт';
    await saveSettings({ ...(await getSettings()), auto: on });
    await log('settings', `Автопланирование ${on ? 'включено' : 'выключено'} командой /ig`, { by: 'telegram' });
    return reply(on ? 'Автопланирование Instagram включено. Каждый пост всё равно придёт сюда на подтверждение (если это не выключено в панели).' : 'Автопланирование Instagram выключено.');
  }
  const num = a.replace(/^https?:\/\/t\.me\/[^/]+\//, '');
  if (/^\d+$/.test(num)) {
    const products = (await loadDynamic()).filter((p) => p.id === `tg${num}` || p.id.startsWith(`tg${num}-`));
    if (!products.length) return reply(`Товар из поста ${num} не найден (синхронизируются посты начиная с ${SYNC_FROM_MESSAGE_ID}, с ценой и фото).`);
    const out = [];
    for (const p of products) {
      try { const post = await createDraft(p.id, { allowRepeat: /^(again|заново)$/i.test(args[1] || '') }, { by: 'telegram' }); await sendForApproval(post.id, { by: 'telegram' }); }
      catch (e) { out.push(`${p.id}: ${e.message}`); }
    }
    return out.length ? reply(out.join('\n')) : null;
  }
  const [settings, posts, auth] = await Promise.all([getSettings(), allPosts(), igAuth().catch(() => null)]);
  const count = (s) => posts.filter((p) => p.status === s).length;
  const last = posts.filter((p) => ['published', 'failed'].includes(p.status)).slice(0, 5)
    .map((p) => `${p.status === 'published' ? '✅' : '⚠️'} ${p.productName}${p.permalink ? ` ${p.permalink}` : p.error ? ` — ${p.error}` : ''}`);
  const next = posts.filter((p) => ['approved', 'pending'].includes(p.status) && p.scheduledAt).sort((x, y) => x.scheduledAt - y.scheduledAt).slice(0, 5)
    .map((p) => `${fmtLocal(p.scheduledAt)} — ${p.productName} (${STATUS[p.status]})`);
  return reply([
    `Instagram: ${auth ? `@${auth.username} ✓` : 'не подключён — https://zarda.shop/admin'}`,
    `Автопланирование: ${settings.auto ? `вкл (${settings.slots.join(', ')}, до ${settings.perDay}/день)` : 'выкл'}; подтверждение: ${settings.approval ? 'обязательно' : 'выкл'}`,
    `Ждут подтверждения: ${count('pending')}, опубликовано: ${count('published')}, ошибок: ${count('failed')}`,
    ...(next.length ? ['', 'Запланировано:', ...next] : []),
    ...(last.length ? ['', 'Последние:', ...last] : []),
  ].join('\n'));
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) return res.status(503).json({ ok: false });
  if (req.headers['x-telegram-bot-api-secret-token'] !== await webhookSecret(token)) return res.status(401).json({ ok: false });

  let update = req.body;
  try { if (typeof update === 'string') update = JSON.parse(update); } catch { update = null; }
  if (!update || typeof update !== 'object') return res.status(200).json({ ok: true });

  let later = null;
  try {
    const post = update.channel_post || update.edited_channel_post;
    if (post) {
      const fromChannel = String(post.chat?.username || '').toLowerCase() === CHANNEL.toLowerCase()
        || (process.env.TELEGRAM_CHANNEL_ID && String(post.chat?.id) === process.env.TELEGRAM_CHANNEL_ID);
      if (fromChannel && post.message_id >= SYNC_FROM_MESSAGE_ID && storeReady()) {
        await savePost(post);
        // Instagram: the planner (api/ig?action=cron) notices the new product and offers a post for confirmation.
      }
    }
    if (update.callback_query?.data?.startsWith('igp:')) {
      const cb = update.callback_query;
      const r = await handleCallback(cb, token);
      await tg(token, 'answerCallbackQuery', { callback_query_id: cb.id, text: r.text, show_alert: false });
      // publish() itself reports success / failure to the chat; only unexpected exceptions are reported here.
      if (r.after) later = async () => { try { await r.after(); } catch (e) { await notifyChat(`⚠️ Instagram: ${e.message}`); } };
    }
    // Status buttons under site orders («so:<id>:<status>», lib/siteorders.js) — only in the order chat.
    if (isStatusCallback(update.callback_query?.data)) {
      const q = update.callback_query;
      if (storeReady() && String(q.message?.chat?.id) === String(process.env.TELEGRAM_CHAT_ID)) await handleStatusCallback(token, q);
      else await tg(token, 'answerCallbackQuery', { callback_query_id: q.id });
    }
    const msg = update.message;
    const adminChat = process.env.TELEGRAM_CHAT_ID;
    if (msg?.text?.startsWith('/') && adminChat && String(msg.chat?.id) === String(adminChat)) {
      await handleCommand(token, msg.chat.id, msg.text);
    } else if (msg?.chat?.type === 'private' && storeReady() && String(msg.chat.id) !== String(adminChat)) {
      await handleCustomerMessage(token, msg);
    }
    // Buttons under order cards work only in the order chat.
    const q = update.callback_query;
    if (q && adminChat && String(q.message?.chat?.id) === String(adminChat) && isOrderCallback(q.data) && storeReady()) {
      await handleOrderCallback(token, q);
    }
  } catch (e) {
    // Answer 200 anyway so Telegram doesn't retry forever; the error goes to Vercel logs.
    console.error('telegram webhook error:', e.message);
  }
  // Publishing after a «✅ Подтвердить» button runs after the answer to Telegram (Vercel waitUntil).
  if (later) {
    const pending = afterResponse(later);
    if (pending) await pending; // no waitUntil on this platform: finish before answering
  }
  return res.status(200).json({ ok: true });
}
