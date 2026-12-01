// Server-only: the Instagram publishing workflow.
//
//   product ─► draft ─► pending (sent to Telegram for confirmation) ─► approved ─► publishing ─► published
//                                       └► rejected                                  └► failed (can retry)
// Guarantees
//   • Nothing is published without an approval (panel button, Telegram button) — or auto mode with
//     «подтверждение» switched OFF by the owner.
//   • One product is never published twice unless the post has allowRepeat (set by the owner in the panel).
//   • Out-of-stock / hidden products are never published (checked again right before publishing).
//   • A publishing lock + status re-check make repeated runs (cron, buttons, retries) safe.
//   • Every action goes to the journal (lib/igstore.js log).
import { redis, tg } from './tgstore.js';
import { P, STATUS, ACTIVE, getSettings, getPost, savePost, allPosts, publishedMap, log, lock, unlock, local, at, fmtLocal, newId } from './igstore.js';
import { igAuth, publishMedia, checkImageUrl, explain, mediaInsights, publishingQuota, SITE } from './igapi.js';
import { loadCatalog, findProduct } from './igcatalog.js';
import { igImageUrl, pickImages, formatFor, templateBody, buildCaption, hasPrice, aiVariants, aiReady } from './igcontent.js';

export const FORMAT_LABEL = { PHOTO: 'Фото', CAROUSEL: 'Карусель', REELS: 'Reels' };

// ---- drafts -------------------------------------------------------------------------
/**
 * Creates a post for a product. opts: {lang, format, images (absolute shop urls), fit, scheduledAt, source, ai, allowRepeat}
 * Throws when the product is unknown / not in stock / already published (without allowRepeat) / already has an active post.
 */
export async function createDraft(productId, opts = {}, { by = 'panel' } = {}) {
  const settings = await getSettings();
  const product = await findProduct(productId);
  if (!product) throw new Error(`товар ${productId} не найден на сайте`);
  if (!product.inStock) throw new Error(`товара «${product.name}» нет в наличии — публикация запрещена`);
  const [published, posts] = await Promise.all([publishedMap(), allPosts()]);
  if (published[productId] && !opts.allowRepeat) throw new Error(`«${product.name}» уже опубликован. Повтор — только с вашего разрешения (галочка «Разрешить повтор»)`);
  const active = posts.find((p) => p.productId === productId && ACTIVE.has(p.status));
  if (active) throw new Error(`для «${product.name}» уже есть пост в работе (${STATUS[active.status]})`);

  const lang = opts.lang === 'uz' || opts.lang === 'ru' ? opts.lang : settings.lang;
  const fit = opts.fit === 'contain' || opts.fit === 'cover' ? opts.fit : settings.fit;
  const allowed = new Set(product.images);
  const images = (Array.isArray(opts.images) && opts.images.length ? opts.images.filter((u) => allowed.has(u)) : pickImages(product, settings.maxPhotos)).slice(0, 10);
  if (!images.length) throw new Error('у товара нет фото');
  const format = formatFor(images, opts.format);

  let variants = [templateBody(product, lang)];
  let aiError;
  if ((opts.ai ?? settings.ai) && aiReady()) {
    const r = await aiVariants(product, lang);
    variants = [...r.variants, ...variants];
    aiError = r.error;
  }
  const post = {
    id: newId(),
    productId,
    productName: product.name,
    category: product.category,
    lang, format, fit, images,
    caption: buildCaption(variants[0], product, lang),
    variants,
    status: 'draft',
    scheduledAt: Number(opts.scheduledAt) || null,
    slot: opts.slot || null,
    allowRepeat: !!opts.allowRepeat,
    source: opts.source || by,
    createdAt: Date.now(),
    aiError,
  };
  await savePost(post);
  await log('draft', `Черновик: ${product.name} (${productId}), ${FORMAT_LABEL[format]}, ${images.length} фото, ${lang.toUpperCase()}`, { postId: post.id, by });
  return post;
}

/** Edit from the panel. Published / publishing posts can't be edited. */
export async function updateDraft(id, patch, { by = 'panel' } = {}) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  if (!['draft', 'pending', 'approved', 'failed', 'manual'].includes(post.status)) throw new Error(`пост уже ${STATUS[post.status].toLowerCase()}`);
  const product = await findProduct(post.productId);
  if (!product) throw new Error('товар больше не найден на сайте');
  if (typeof patch.caption === 'string') {
    const c = patch.caption.replace(/\r/g, '').trim();
    if (!c) throw new Error('пустая подпись');
    if (c.length > 2200) throw new Error('подпись длиннее 2200 символов (лимит Instagram)');
    if ((c.match(/#\S+/g) || []).length > 30) throw new Error('больше 30 хештегов (лимит Instagram)');
    if (hasPrice(c.split('\n🕐')[0]) && !patch.allowPrice) throw new Error('в подписи похоже есть цена — по правилам магазина цены в Instagram не публикуются');
    post.caption = c;
    post.captionEdited = true;
  }
  if (patch.lang === 'ru' || patch.lang === 'uz') {
    if (patch.lang !== post.lang && typeof patch.caption !== 'string') {
      post.variants = [templateBody(product, patch.lang)];
      post.caption = buildCaption(post.variants[0], product, patch.lang);
      post.captionEdited = false;
    }
    post.lang = patch.lang;
  }
  if (Array.isArray(patch.images)) {
    const allowed = new Set(product.images);
    const imgs = patch.images.filter((u) => allowed.has(u)).slice(0, 10);
    if (!imgs.length) throw new Error('выберите хотя бы одно фото');
    post.images = imgs;
  }
  if (patch.fit === 'cover' || patch.fit === 'contain') post.fit = patch.fit;
  if (patch.format) post.format = formatFor(post.images, patch.format);
  else post.format = formatFor(post.images, post.format === 'PHOTO' ? 'PHOTO' : post.format);
  if ('allowRepeat' in patch) post.allowRepeat = !!patch.allowRepeat;
  if ('scheduledAt' in patch) post.scheduledAt = Number(patch.scheduledAt) || null;
  if (post.status === 'failed') post.status = 'draft';
  await savePost(post);
  await log('edit', `Изменён пост ${post.productName}`, { postId: id, by });
  return post;
}

/** AI variants for an existing post (panel «Варианты AI»). */
export async function regenerate(id, lang) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  const product = await findProduct(post.productId);
  const l = lang === 'uz' || lang === 'ru' ? lang : post.lang;
  const r = await aiVariants(product, l);
  const variants = [...r.variants, templateBody(product, l)];
  return { variants: variants.map((v) => buildCaption(v, product, l)), error: r.error };
}

// ---- approval -------------------------------------------------------------------------
/** when: 'now' → publish immediately; a timestamp → publish at that time; undefined → keep scheduledAt or publish now. */
export async function approve(id, { when, by = 'panel' } = {}) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  if (post.status === 'published') return { post, published: false, note: 'уже опубликован' };
  if (!['draft', 'pending', 'failed', 'approved'].includes(post.status)) throw new Error(`нельзя подтвердить: ${STATUS[post.status]}`);
  if (when === 'now') post.scheduledAt = null;
  else if (Number(when) > 0) post.scheduledAt = Number(when);
  post.status = 'approved';
  post.approvedAt = Date.now();
  post.approvedBy = by;
  post.error = null;
  await savePost(post);
  await log('approve', `Подтверждён: ${post.productName}${post.scheduledAt ? ` на ${fmtLocal(post.scheduledAt)}` : ' — публикуем сейчас'}`, { postId: id, by });
  const due = !post.scheduledAt || post.scheduledAt <= Date.now();
  if (!due) return { post, published: false };
  const result = await publish(id, { by });
  return { post: await getPost(id), published: result.ok, error: result.error };
}

export async function reject(id, { by = 'panel', reason = '' } = {}) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  if (['published', 'publishing'].includes(post.status)) throw new Error('пост уже опубликован');
  post.status = 'rejected';
  post.rejectedAt = Date.now();
  await savePost(post);
  if (post.slot) await redis([['DEL', `${P}slot:${post.slot}`]]);
  await log('reject', `Отклонён: ${post.productName}${reason ? ` (${reason})` : ''}`, { postId: id, by });
  return post;
}

/** «Опубликовать позже» — moves the post to the next free slot of the plan. */
export async function postpone(id, { by = 'telegram' } = {}) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  if (['published', 'publishing', 'rejected'].includes(post.status)) throw new Error(`нельзя перенести: ${STATUS[post.status]}`);
  const when = await nextFreeSlot(Math.max(Date.now(), post.scheduledAt || 0) + 60_000);
  if (post.slot) await redis([['DEL', `${P}slot:${post.slot}`]]);
  post.scheduledAt = when.ts;
  post.slot = when.key;
  await redis([['SET', `${P}slot:${when.key}`, post.id, 'EX', String(3 * 86400)]]);
  await savePost(post);
  await log('postpone', `Перенесён: ${post.productName} → ${fmtLocal(when.ts)}`, { postId: id, by });
  return post;
}

async function nextFreeSlot(after) {
  const s = await getSettings();
  for (let d = 0; d < 14; d++) {
    const date = local(after + d * 86400_000).date;
    for (const hm of s.slots) {
      const ts = at(date, hm);
      if (ts <= after) continue;
      const key = `${date}T${hm}`;
      const [taken] = await redis([['GET', `${P}slot:${key}`]]);
      if (!taken) return { ts, key };
    }
  }
  return { ts: after + 86400_000, key: `${local(after + 86400_000).date}Tx` };
}

// ---- publishing -----------------------------------------------------------------------
/** Publishes an APPROVED post. Safe to call repeatedly. Returns {ok, error?, permalink?}. */
export async function publish(id, { by = 'system', notify = true } = {}) {
  if (!(await lock(id))) return { ok: false, error: 'уже публикуется' };
  let post;
  try {
    post = await getPost(id);
    if (!post) return { ok: false, error: 'пост не найден' };
    if (post.status === 'published') return { ok: true, permalink: post.permalink, note: 'уже опубликован' };
    if (post.status !== 'approved') return { ok: false, error: `пост не подтверждён (${STATUS[post.status]})` };

    const fail = async (msg, status = 'failed') => {
      post.status = status;
      post.error = msg;
      post.attempts = (post.attempts || 0) + 1;
      await savePost(post);
      await log(status === 'manual' ? 'manual' : 'error', `${post.productName}: ${msg}`, { postId: id, by });
      if (notify) await notifyChat(`${status === 'manual' ? '📦' : '⚠️'} Instagram: «${post.productName}» — ${msg}\nПанель: ${SITE}/admin#post=${id}`);
      return { ok: false, error: msg };
    };

    // 1. the product must still exist and be in stock
    const product = await findProduct(post.productId);
    if (!product) return fail('товар удалён с сайта');
    if (!product.inStock) return fail('товара нет в наличии — публикация отменена');
    // 2. no repeats without permission
    const published = await publishedMap();
    if (published[post.productId] && published[post.productId] !== id && !post.allowRepeat) return fail('этот товар уже опубликован — нужен ваш разрешающий флаг «повтор»');
    // 3. Reels: Instagram needs a public video URL; channel videos can't be fetched by the bot (Telegram 20 MB limit)
    if (post.format === 'REELS') return fail('Reels: у товара нет публичного видеофайла — материалы подготовлены для ручной публикации', 'manual');
    // 4. connection
    const auth = await igAuth().catch((e) => { throw new Error(explain(e)); });
    if (!auth) return fail('Instagram не подключён — подключите в панели (Meta OAuth)');
    // 5. photos must be reachable over public HTTPS (Instagram downloads them itself)
    const urls = post.images.map((u) => igImageUrl(u, post.fit));
    for (const u of urls) {
      const problem = await checkImageUrl(u);
      if (problem) return fail(`фото не прошло проверку: ${problem}`);
    }
    post.status = 'publishing';
    post.publishStartedAt = Date.now();
    await savePost(post);
    await log('publishing', `Публикую: ${post.productName} (${FORMAT_LABEL[post.format]}, ${urls.length} фото)`, { postId: id, by });

    let res;
    try {
      res = await publishMedia(auth, { images: post.format === 'PHOTO' ? urls.slice(0, 1) : urls, caption: post.caption });
    } catch (e) {
      post.status = 'approved'; // so that fail() below records it; failed posts can be retried from the panel
      return fail(`ошибка Instagram: ${explain(e)}`);
    }
    post.status = 'published';
    post.publishedAt = Date.now();
    post.igMediaId = res.id;
    post.permalink = res.permalink;
    post.error = null;
    await savePost(post);
    await redis([['HSET', `${P}byproduct`, post.productId, id], ['SADD', `${P}seen`, post.productId]]);
    await log('publish', `Опубликован: ${post.productName} → ${res.permalink || res.id}`, { postId: id, by, media: res.id });
    if (notify) await notifyChat(`✅ Опубликовано в Instagram: «${post.productName}»\n${res.permalink || `media ${res.id}`}`);
    return { ok: true, permalink: res.permalink, id: res.id };
  } catch (e) {
    const msg = e?.message || String(e);
    if (post && post.status !== 'published') {
      post.status = 'failed'; post.error = msg; await savePost(post).catch(() => {});
    }
    await log('error', `Публикация ${id}: ${msg}`, { postId: id, by });
    if (notify) await notifyChat(`⚠️ Instagram: ошибка публикации — ${msg}`);
    return { ok: false, error: msg };
  } finally {
    await unlock(id);
  }
}

// ---- Telegram ---------------------------------------------------------------------------
export async function notifyChat(text, extra = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return null;
  return tg(token, 'sendMessage', { chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true, ...extra });
}

export function approvalKeyboard(id) {
  return {
    inline_keyboard: [
      [{ text: '✅ Подтвердить', callback_data: `igp:ok:${id}` }, { text: '❌ Отклонить', callback_data: `igp:no:${id}` }],
      [{ text: '⏰ Опубликовать позже', callback_data: `igp:later:${id}` }, { text: '✏️ Отредактировать', url: `${SITE}/admin#post=${id}` }],
    ],
  };
}

/** Sends the finished post (first photo + full caption) to the order chat with the 4 buttons; status → pending. */
export async function sendForApproval(id, { by = 'system' } = {}) {
  const post = await getPost(id);
  if (!post) throw new Error('пост не найден');
  if (['published', 'publishing', 'rejected'].includes(post.status)) throw new Error(`нельзя отправить: ${STATUS[post.status]}`);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) throw new Error('Telegram-бот не настроен (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)');
  const head = [
    '📝 Публикация ожидает подтверждения',
    `Товар: ${post.productName} (${post.productId})`,
    `Формат: ${FORMAT_LABEL[post.format]}${post.format === 'CAROUSEL' ? `, ${post.images.length} фото` : ''} · ${post.lang.toUpperCase()}`,
    `Время: ${post.scheduledAt ? fmtLocal(post.scheduledAt) : 'сразу после подтверждения'}`,
    '',
  ].join('\n');
  const full = `${head}${post.caption}`;
  const photo = await tg(token, 'sendPhoto', {
    chat_id: chat, photo: post.images[0], caption: full.length <= 1024 ? full : `${full.slice(0, 990)}…\n(полный текст ниже)`,
    reply_markup: full.length <= 1024 ? approvalKeyboard(id) : undefined,
  });
  if (!photo.ok) throw new Error(`Telegram: ${photo.description || 'не отправилось'}`);
  if (full.length > 1024) {
    const r = await tg(token, 'sendMessage', { chat_id: chat, text: post.caption, reply_markup: approvalKeyboard(id), disable_web_page_preview: true });
    if (!r.ok) throw new Error(`Telegram: ${r.description || 'не отправилось'}`);
  }
  if (post.status === 'draft' || post.status === 'failed') post.status = 'pending';
  post.sentToTelegramAt = Date.now();
  await savePost(post);
  await log('telegram', `Отправлен на подтверждение в Telegram: ${post.productName}`, { postId: id, by });
  return post;
}

/** Handles the inline buttons from the order chat. Returns the text for answerCallbackQuery. */
export async function handleCallback(cb, token) {
  const chat = process.env.TELEGRAM_CHAT_ID;
  const fromChat = String(cb.message?.chat?.id || '');
  if (!chat || fromChat !== String(chat)) return { text: 'Нет доступа' };
  const approvers = String(process.env.IG_APPROVER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (approvers.length && !approvers.includes(String(cb.from?.id))) return { text: 'У вас нет права подтверждать публикации' };
  const [, action, id] = String(cb.data || '').split(':');
  const who = `telegram:${cb.from?.username || cb.from?.id}`;
  const done = async (text) => {
    if (cb.message) await tg(token, 'editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
    return { text, after: null };
  };
  try {
    if (action === 'new') {
      const post = await createDraft(id, {}, { by: who });
      await sendForApproval(post.id, { by: who });
      return { text: 'Пост подготовлен — проверьте и подтвердите' };
    }
    if (action === 'ok') {
      const post = await getPost(id);
      if (!post) return { text: 'Пост не найден' };
      if (post.status === 'published') return done('Уже опубликован');
      const due = !post.scheduledAt || post.scheduledAt <= Date.now();
      if (!due) {
        await approve(id, { by: who }); // keeps its time
        await notifyChat(`✅ «${post.productName}» подтверждён, выйдет ${fmtLocal(post.scheduledAt)}`);
        return done('Подтверждено');
      }
      // Publish after answering Telegram (publishing can take ~20–40 s).
      await done('Подтверждено — публикую…');
      return { text: 'Подтверждено — публикую…', after: () => approve(id, { when: 'now', by: who }) };
    }
    if (action === 'no') { await reject(id, { by: who }); await notifyChat('❌ Публикация отклонена.'); return done('Отклонено'); }
    if (action === 'later') {
      const p = await postpone(id, { by: who });
      await notifyChat(`⏰ «${p.productName}» перенесён на ${fmtLocal(p.scheduledAt)}. Подтвердить можно кнопкой выше.`);
      return { text: `Перенесено на ${fmtLocal(p.scheduledAt)}` };
    }
    return { text: 'Неизвестная команда' };
  } catch (e) {
    await log('error', `Кнопка ${action}: ${e.message}`, { postId: id, by: who });
    return { text: `Ошибка: ${e.message}`.slice(0, 190) };
  }
}

// ---- smart picker -----------------------------------------------------------------------
const SEASON = { winter: [11, 12, 1, 2], summer: [5, 6, 7, 8] };

/** Next product for the plan: in stock, never published, not in work; varied categories, season, new first. */
export async function pickProduct({ exclude = new Set(), stats = null } = {}) {
  const [catalog, published, posts] = await Promise.all([loadCatalog(), publishedMap(), allPosts()]);
  const busy = new Set(posts.filter((p) => ACTIVE.has(p.status)).map((p) => p.productId));
  const recent = posts.filter((p) => ['published', 'approved', 'pending', 'publishing'].includes(p.status))
    .sort((a, b) => (b.scheduledAt || b.publishedAt || b.createdAt) - (a.scheduledAt || a.publishedAt || a.createdAt))
    .slice(0, 3).map((p) => p.category);
  const month = local().month;
  const catScore = stats?.categoryScore || {};
  const candidates = catalog.filter((p) => p.inStock && p.images.length && !published[p.id] && !busy.has(p.id) && !exclude.has(p.id));
  const day = local().date;
  const scored = candidates.map((p) => {
    let s = 0;
    if (p.isNew) s += 3;
    if (p.featured) s += 2;
    if (p.winter && SEASON.winter.includes(month)) s += 3;
    if (p.winter && SEASON.summer.includes(month)) s -= 3;
    if (['tops', 'shoes'].includes(p.category) && SEASON.summer.includes(month)) s += 2;
    if (p.category === 'outerwear' && SEASON.summer.includes(month)) s -= 2;
    s -= recent.filter((c) => c === p.category).length * 2.5; // variety
    if (p.images.length >= 3) s += 1;
    s += (catScore[p.category] || 0) * 2;  // 0…1 from insights (reach + clicks), only when data exists
    // stable tie-break that changes every day
    let h = 0; for (const ch of `${day}:${p.id}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return { p, s: s + (h % 1000) / 10000 };
  }).sort((a, b) => b.s - a.s);
  return scored[0]?.p || null;
}

// ---- cron: plan, publish due, detect new products, insights --------------------------------
export async function runCron({ now = Date.now() } = {}) {
  const report = { at: now, published: [], planned: [], newProducts: [], errors: [] };
  const settings = await getSettings();
  const l = local(now);

  // 1. publish approved posts whose time has come (max 2 per run: the function has 60 s)
  const posts = await allPosts();
  const due = posts.filter((p) => p.status === 'approved' && (!p.scheduledAt || p.scheduledAt <= now)).slice(0, 2);
  for (const p of due) {
    const r = await publish(p.id, { by: 'cron' });
    (r.ok ? report.published : report.errors).push({ id: p.id, product: p.productName, ...r });
  }
  // A post stuck in «publishing» (function killed) for > 10 min goes back to failed so it can be retried.
  for (const p of posts.filter((x) => x.status === 'publishing' && now - (x.publishStartedAt || 0) > 10 * 60_000)) {
    p.status = 'failed'; p.error = 'публикация прервалась — проверьте Instagram и при необходимости повторите';
    await savePost(p); await log('error', `${p.productName}: ${p.error}`, { postId: p.id, by: 'cron' });
  }

  // 2. new products on the site
  try {
    const catalog = await loadCatalog();
    const [seenRaw] = await redis([['SMEMBERS', `${P}seen`]]);
    const seen = new Set(seenRaw || []);
    const ids = catalog.map((p) => p.id);
    if (!seen.size) {
      await redis([['SADD', `${P}seen`, ...ids]]); // first run: remember the current catalog, no flood of messages
    } else {
      const fresh = catalog.filter((p) => !seen.has(p.id));
      if (fresh.length) await redis([['SADD', `${P}seen`, ...fresh.map((p) => p.id)]]);
      for (const p of fresh.slice(0, 5)) {
        report.newProducts.push(p.id);
        await log('new', `Новый товар обнаружен: ${p.name} (${p.id})`, { by: 'cron' });
        await notifyChat(`🆕 Новый товар на сайте: ${p.name}\n${p.url}`, p.inStock ? {
          reply_markup: { inline_keyboard: [[{ text: '📝 Подготовить пост', callback_data: `igp:new:${p.id}` }]] },
        } : {});
      }
    }
  } catch (e) { report.errors.push({ step: 'new', error: e.message }); }

  // 3. auto mode: fill today's slots once a day (after 07:00 Tashkent), send the day's plan
  if (settings.auto && l.hour >= 7) {
    const [first] = await redis([['SET', `${P}plan:${l.date}`, '1', 'NX', 'EX', String(2 * 86400)]]);
    if (first === 'OK') {
      try { report.planned = await planDay(l.date, settings, now); } catch (e) { report.errors.push({ step: 'plan', error: e.message }); }
    }
  }

  // 4. insights every 6 hours
  const [ins] = await redis([['SET', `${P}insights:lock`, '1', 'NX', 'EX', String(6 * 3600)]]);
  if (ins === 'OK') { try { report.insights = await refreshInsights(); } catch (e) { report.errors.push({ step: 'insights', error: e.message }); } }

  await redis([['SET', `${P}cron`, JSON.stringify({ at: now, published: report.published.length, errors: report.errors.length })]]);
  if (report.published.length || report.errors.length || report.planned.length) {
    await log('cron', `Планировщик: опубликовано ${report.published.length}, запланировано ${report.planned.length}, ошибок ${report.errors.length}`, { by: 'cron' });
  }
  return report;
}

async function planDay(date, settings, now) {
  const posts = await allPosts();
  const today = posts.filter((p) => p.scheduledAt && local(p.scheduledAt).date === date && !['rejected', 'failed'].includes(p.status));
  const publishedToday = posts.filter((p) => p.publishedAt && local(p.publishedAt).date === date).length;
  let room = settings.perDay - Math.max(today.length, publishedToday);
  const stats = await analytics().catch(() => null);
  const planned = [];
  const exclude = new Set();
  for (const hm of settings.slots) {
    if (room <= 0) break;
    const ts = at(date, hm);
    if (ts < now + 5 * 60_000) continue;
    const key = `${date}T${hm}`;
    const [free] = await redis([['SET', `${P}slot:${key}`, 'reserving', 'NX', 'EX', String(3 * 86400)]]);
    if (free !== 'OK') continue;
    const product = await pickProduct({ exclude, stats });
    if (!product) { await redis([['DEL', `${P}slot:${key}`]]); break; }
    exclude.add(product.id);
    try {
      const post = await createDraft(product.id, { scheduledAt: ts, slot: key, source: 'auto' }, { by: 'auto' });
      await redis([['SET', `${P}slot:${key}`, post.id, 'EX', String(3 * 86400)]]);
      if (settings.approval) await sendForApproval(post.id, { by: 'auto' });
      else await approve(post.id, { by: 'auto (без подтверждения)' });
      planned.push({ hm, product: product.name, id: post.id });
      room--;
    } catch (e) {
      await redis([['DEL', `${P}slot:${key}`]]);
      await log('error', `План ${key}: ${e.message}`, { by: 'auto' });
    }
  }
  const lines = planned.length
    ? planned.map((x) => `${x.hm} — ${x.product}`).join('\n')
    : 'Свободных товаров для публикации нет (все опубликованы или нет в наличии). Разрешите повтор в панели.';
  await notifyChat(`📅 Контент-план на ${date.split('-').reverse().join('.')} готов:\n${lines}${planned.length && settings.approval ? '\n\nКаждый пост выйдет только после вашего подтверждения.' : ''}`);
  return planned;
}

// ---- analytics ------------------------------------------------------------------------------
export async function refreshInsights() {
  const auth = await igAuth();
  if (!auth) return 0;
  const posts = (await allPosts()).filter((p) => p.status === 'published' && p.igMediaId && Date.now() - p.publishedAt < 45 * 86400_000);
  let n = 0;
  for (const p of posts.slice(0, 25)) {
    try { p.insights = await mediaInsights(auth, p.igMediaId); await savePost(p); n++; } catch (e) { console.error('insights', p.id, e.message); }
  }
  return n;
}

/** Aggregates for the panel and the AI: by category, by hour, clicks (CTR), top posts. No conclusions about sales. */
export async function analytics() {
  const [posts, clicksRaw] = await Promise.all([allPosts(), redis([['HGETALL', `${P}clicks`]])]);
  const clicks = {};
  for (let i = 0; i + 1 < (clicksRaw[0] || []).length; i += 2) clicks[clicksRaw[0][i]] = Number(clicksRaw[0][i + 1]);
  const pub = posts.filter((p) => p.status === 'published');
  const rows = pub.map((p) => {
    const i = p.insights || {};
    const c = p.clicks ?? 0;
    return {
      id: p.id, product: p.productName, productId: p.productId, category: p.category, format: p.format, lang: p.lang,
      hour: local(p.publishedAt).hour, publishedAt: p.publishedAt, permalink: p.permalink,
      reach: i.reach ?? null, views: i.views ?? null, likes: i.likes ?? null, comments: i.comments ?? null,
      saved: i.saved ?? null, shares: i.shares ?? null, interactions: i.total_interactions ?? null,
      clicks: c, ctr: i.reach ? +(c / i.reach * 100).toFixed(2) : null,
    };
  });
  const group = (key) => {
    const g = {};
    for (const r of rows) {
      const k = r[key];
      g[k] ||= { posts: 0, reach: 0, interactions: 0, clicks: 0, withData: 0 };
      g[k].posts++;
      g[k].clicks += r.clicks;
      if (r.reach != null) { g[k].withData++; g[k].reach += r.reach; g[k].interactions += r.interactions || 0; }
    }
    return Object.fromEntries(Object.entries(g).map(([k, v]) => [k, {
      posts: v.posts, avgReach: v.withData ? Math.round(v.reach / v.withData) : null,
      avgInteractions: v.withData ? +(v.interactions / v.withData).toFixed(1) : null,
      clicks: v.clicks, ctr: v.reach ? +(v.clicks / v.reach * 100).toFixed(2) : null,
    }]));
  };
  const byCategory = group('category');
  const byHour = group('hour');
  const maxReach = Math.max(1, ...Object.values(byCategory).map((v) => v.avgReach || 0));
  const categoryScore = Object.fromEntries(Object.entries(byCategory)
    .filter(([, v]) => v.posts >= 2 && v.avgReach != null).map(([k, v]) => [k, +(v.avgReach / maxReach).toFixed(2)]));
  const bestHours = Object.entries(byHour).filter(([, v]) => v.posts >= 2 && v.avgReach != null)
    .sort((a, b) => b[1].avgReach - a[1].avgReach).slice(0, 3).map(([h, v]) => ({ hour: `${String(h).padStart(2, '0')}:00`, avgReach: v.avgReach, posts: v.posts }));
  return {
    totals: { published: pub.length, failed: posts.filter((p) => p.status === 'failed').length, withInsights: rows.filter((r) => r.reach != null).length, clicks: Object.values(clicks).reduce((a, b) => a + b, 0) },
    byCategory, byHour, bestHours, categoryScore, clicksByProduct: clicks,
    top: [...rows].filter((r) => r.reach != null).sort((a, b) => (b.interactions || 0) - (a.interactions || 0)).slice(0, 5),
    rows,
    note: 'Охваты и лайки показывают интерес, а не продажи. Переходы — по ссылке zarda.shop/go/<артикул> из подписи.',
  };
}

/** zarda.shop/go/<productId> — counts the click for the product and its last Instagram post. */
export async function countClick(productId) {
  const published = await publishedMap();
  const cmds = [['HINCRBY', `${P}clicks`, productId, '1']];
  await redis(cmds);
  const postId = published[productId];
  if (postId) {
    const post = await getPost(postId);
    if (post) { post.clicks = (post.clicks || 0) + 1; await savePost(post); }
  }
}

export async function status() {
  const [settings, auth, cronRaw] = await Promise.all([
    getSettings(),
    igAuth().catch((e) => ({ error: explain(e) })),
    redis([['GET', `${P}cron`]]),
  ]);
  let account = null;
  let quota = null;
  if (auth?.token) { account = { username: auth.username, userId: auth.userId, source: auth.source, refreshedAt: auth.refreshedAt, expiresAt: auth.expiresAt }; quota = await publishingQuota(auth); }
  let cron = null; try { cron = JSON.parse(cronRaw[0]); } catch { /* none */ }
  return {
    settings,
    instagram: account ? { connected: true, ...account, quota } : { connected: false, error: auth?.error || null },
    oauthReady: !!(process.env.IG_APP_ID && process.env.IG_APP_SECRET),
    telegram: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    ai: aiReady(),
    cronSecret: !!process.env.IG_CRON_SECRET,
    cron,
    now: Date.now(),
  };
}
