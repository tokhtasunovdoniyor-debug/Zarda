// /api/ig — the Instagram publishing system (panel API, cron, OAuth, click counter). One function on purpose:
// Vercel Hobby allows a limited number of functions.
//
//   GET  /go/<productId>               → /api/ig?go=…        click counter → product page (public)
//   GET  /ig/oauth                     → /api/ig?action=oauth Meta OAuth callback (guarded by the single-use state)
//   GET  /api/ig?action=connect        start Meta OAuth (admin)
//   GET|POST /api/ig?action=cron       planner tick (Authorization: Bearer IG_CRON_SECRET) — cron-job.org every 5 min
//   GET  /api/ig?action=state|products|posts|log|analytics|orders   (admin)
//   POST /api/ig  {action: login|logout|draft|update|variants|approve|reject|send|postpone|settings|disconnect|ai_report|retry|order_status}
//   orders / order_status = status of site orders shown to customers at zarda.shop/order (lib/siteorders.js)
//        POST needs the admin cookie + header «X-Zarda-Admin: 1» (CSRF guard; cookie is SameSite=Strict too).
import { storeReady, redis } from '../lib/tgstore.js';
import { isAdmin, login, logoutCookie, isCron, adminConfigured } from '../lib/igauth.js';
import { P, getSettings, saveSettings, cleanSettings, allPosts, getPost, savePost, readLog, log, publishedMap, STATUS } from '../lib/igstore.js';
import { authorizeUrl, finishOAuth, disconnect, oauthConfigured, explain, igAuth, publishMedia } from '../lib/igapi.js';
import { loadCatalog } from '../lib/igcatalog.js';
import { igImageUrl, aiReport } from '../lib/igcontent.js';
import * as W from '../lib/igposts.js';
import { listOrders, setStatus, SO_STATUSES, statusUrl } from '../lib/siteorders.js';

const send = (res, code, body) => { res.setHeader('Cache-Control', 'no-store'); return res.status(code).json(body); };
const redirect = (res, to) => { res.setHeader('Cache-Control', 'no-store'); res.statusCode = 302; res.setHeader('Location', to); return res.end(); };

function body(req) {
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  return b && typeof b === 'object' ? b : {};
}

export default async function handler(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  if (!storeReady()) return send(res, 503, { ok: false, error: 'База (Upstash Redis) не подключена' });
  const q = req.query || {};

  // ---- public: click counter ----
  if (q.go) {
    const id = String(q.go).toLowerCase();
    if (!/^[a-z0-9-]{2,40}$/.test(id)) return redirect(res, '/catalog');
    try { await W.countClick(id); } catch (e) { console.error('click count:', e.message); }
    return redirect(res, `/product?id=${encodeURIComponent(id)}&utm_source=instagram&utm_medium=social&utm_campaign=zarda_autopost`);
  }

  // ---- cron ----
  if (q.action === 'cron') {
    if (!isCron(req)) return send(res, 401, { ok: false, error: 'bad cron key' });
    try { return send(res, 200, { ok: true, ...(await W.runCron()) }); } catch (e) {
      await log('error', `Планировщик упал: ${e.message}`, { by: 'cron' });
      return send(res, 500, { ok: false, error: e.message });
    }
  }

  // ---- login / logout ----
  if (req.method === 'POST') {
    const b = body(req);
    if (b.action === 'login') {
      const r = await login(req, b.password);
      await log('login', r.ok ? 'Вход в панель' : `Неудачный вход: ${r.error}`, { by: 'panel' });
      if (r.ok) res.setHeader('Set-Cookie', r.cookie);
      return send(res, r.ok ? 200 : 401, { ok: r.ok, error: r.error });
    }
    if (b.action === 'logout') { res.setHeader('Set-Cookie', logoutCookie()); return send(res, 200, { ok: true }); }
  }

  const admin = await isAdmin(req);

  // ---- OAuth ----
  if (q.action === 'connect') {
    if (!admin) return redirect(res, '/admin');
    if (!oauthConfigured()) return redirect(res, '/admin#err=' + encodeURIComponent('Нет IG_APP_ID / IG_APP_SECRET в Vercel'));
    const state = Buffer.from(crypto.getRandomValues(new Uint8Array(18))).toString('base64url');
    await redis([['SET', `${P}oauth:${state}`, '1', 'EX', '600']]);
    return redirect(res, authorizeUrl(state));
  }
  if (q.action === 'oauth') {
    // The return from facebook.com is a cross-site navigation, so the SameSite=Strict admin cookie is not
    // sent here. The single-use state (created only by a logged-in admin in 'connect') is the guard instead.
    const [ok] = await redis([['GETDEL', `${P}oauth:${String(q.state || '')}`]]);
    if (!ok) {
      await log('error', 'Подключение Instagram: ссылка устарела или неверная', { by: 'panel' });
      return redirect(res, '/admin#err=' + encodeURIComponent('Ссылка подключения устарела — попробуйте ещё раз'));
    }
    if (q.error) {
      await log('error', `Подключение Instagram: ${q.error_description || q.error}`, { by: 'panel' });
      return redirect(res, '/admin#err=' + encodeURIComponent(`Instagram: ${q.error_description || q.error}`));
    }
    try {
      const me = await finishOAuth(String(q.code || '').replace(/#_$/, ''));
      await log('oauth', `Instagram подключён: @${me.username}`, { by: 'panel' });
      return redirect(res, '/admin#connected');
    } catch (e) {
      await log('error', `Подключение Instagram: ${explain(e)}`, { by: 'panel' });
      return redirect(res, '/admin#err=' + encodeURIComponent(explain(e)));
    }
  }

  if (!admin) return send(res, 401, { ok: false, auth: false, configured: adminConfigured() });

  try {
    // ---- reads ----
    if (req.method === 'GET') {
      if (q.action === 'state') return send(res, 200, { ok: true, ...(await W.status()), statuses: STATUS });
      if (q.action === 'products') {
        const [catalog, published, posts] = await Promise.all([loadCatalog(), publishedMap(), allPosts()]);
        const last = {};
        for (const p of posts) if (!last[p.productId]) last[p.productId] = { id: p.id, status: p.status, permalink: p.permalink || null };
        return send(res, 200, { ok: true, products: catalog.map((p) => ({ ...p, published: !!published[p.id], lastPost: last[p.id] || null })) });
      }
      if (q.action === 'posts') {
        const posts = await allPosts();
        return send(res, 200, { ok: true, posts: posts.map((p) => ({ ...p, igImages: p.images.map((u) => igImageUrl(u, p.fit)) })) });
      }
      if (q.action === 'log') return send(res, 200, { ok: true, log: await readLog(300) });
      if (q.action === 'orders') {
        const orders = await listOrders(200);
        return send(res, 200, { ok: true, statuses: SO_STATUSES.map(({ id, emoji, ru }) => ({ id, emoji, ru })), orders: orders.map(({ token, tgMsg, ...o }) => ({ ...o, link: statusUrl({ id: o.id, token }) })) });
      }
      if (q.action === 'analytics') {
        const [stats, rep] = await Promise.all([W.analytics(), redis([['GET', `${P}ai:report`]])]);
        let ai = null; try { ai = JSON.parse(rep[0]); } catch { /* none */ }
        return send(res, 200, { ok: true, stats, ai });
      }
      return send(res, 400, { ok: false, error: 'unknown action' });
    }

    if (req.method !== 'POST') return send(res, 405, { ok: false });
    if (req.headers['x-zarda-admin'] !== '1') return send(res, 403, { ok: false, error: 'csrf' });
    const b = body(req);
    const id = String(b.id || '');
    switch (b.action) {
      case 'draft': {
        const post = await W.createDraft(String(b.productId || ''), {
          lang: b.lang, format: b.format, images: b.images, fit: b.fit, ai: b.ai, allowRepeat: !!b.allowRepeat,
        });
        return send(res, 200, { ok: true, post });
      }
      case 'update': return send(res, 200, { ok: true, post: await W.updateDraft(id, b.patch || {}) });
      case 'variants': return send(res, 200, { ok: true, ...(await W.regenerate(id, b.lang)) });
      case 'send': return send(res, 200, { ok: true, post: await W.sendForApproval(id, { by: 'panel' }) });
      case 'approve': {
        // when: 'now' | timestamp (ms). The panel shows the finished post and asks for confirmation first.
        const r = await W.approve(id, { when: b.when, by: 'panel' });
        return send(res, 200, { ok: !r.error, ...r });
      }
      case 'order_status': {
        const o = await setStatus(String(b.id || ''), b.status ? String(b.status) : null, { note: typeof b.note === 'string' ? b.note : undefined, by: 'panel' });
        await log('order', `Заказ ${o.id}: ${o.status}${typeof b.note === 'string' ? ' (комментарий)' : ''}`, { by: 'panel' });
        return send(res, 200, { ok: true, order: { id: o.id, status: o.status, note: o.note, history: o.history, updatedAt: o.updatedAt } });
      }
      case 'retry': {
        const post = await getPost(id);
        // A post stuck in «publishing» for > 10 min (function killed by the 60 s limit) can be retried too.
        if (post && post.status === 'publishing' && Date.now() - (post.publishStartedAt || 0) > 10 * 60_000) {
          post.status = 'failed'; post.error = 'публикация прервалась'; await savePost(post);
        }
        if (!post || !['failed', 'approved'].includes(post.status)) return send(res, 400, { ok: false, error: 'повторить можно только пост с ошибкой' });
        const r = await W.approve(id, { when: 'now', by: 'panel (повтор)' });
        return send(res, 200, { ok: !r.error, ...r });
      }
      case 'story': {
        // One photo as an Instagram Story (e.g. a customer review card from t.me/zarda_otziv). Each key is published once.
        const src = String(b.url || '');
        if (!/^https:\/\/(cdn\d*\.telesco\.pe|zarda\.shop)\//.test(src)) return send(res, 400, { ok: false, error: 'фото только из Telegram (telesco.pe) или zarda.shop' });
        const key = String(b.key || src).slice(0, 120);
        const [seen] = await redis([['SISMEMBER', `${P}stories`, key]]);
        if (seen && !b.allowRepeat) return send(res, 400, { ok: false, error: `сторис ${key} уже опубликована` });
        const auth = await igAuth().catch((e) => { throw new Error(explain(e)); });
        const img = `https://wsrv.nl/?url=${encodeURIComponent(src)}&w=1080&output=jpg&q=90`;
        const r = await publishMedia(auth, { images: [img], story: true }).catch((e) => { const m = explain(e); throw new Error(m === e.message ? m : `${m} · ${e.message}`); });
        await redis([['SADD', `${P}stories`, key]]);
        await log('publish', `Сторис опубликована: ${key}`, { by: 'panel' });
        return send(res, 200, { ok: true, id: r.id, key });
      }
      case 'reject': return send(res, 200, { ok: true, post: await W.reject(id, { by: 'panel' }) });
      case 'postpone': return send(res, 200, { ok: true, post: await W.postpone(id, { by: 'panel' }) });
      case 'settings': {
        const before = await getSettings();
        const s = await saveSettings(cleanSettings(b.settings || {}, before));
        const changes = Object.keys(s).filter((k) => JSON.stringify(s[k]) !== JSON.stringify(before[k])).map((k) => `${k}=${JSON.stringify(s[k])}`);
        if (changes.length) await log('settings', `Настройки: ${changes.join(', ')}`, { by: 'panel' });
        return send(res, 200, { ok: true, settings: s });
      }
      case 'disconnect': { await disconnect(); await log('oauth', 'Instagram отключён', { by: 'panel' }); return send(res, 200, { ok: true }); }
      case 'ai_report': {
        const stats = await W.analytics();
        const { rows, ...agg } = stats;
        const r = await aiReport({ ...agg, posts: rows.slice(0, 40) });
        if (!r.error) await redis([['SET', `${P}ai:report`, JSON.stringify({ ...r, at: Date.now() })]]);
        return send(res, 200, { ok: !r.error, ...r });
      }
      default: return send(res, 400, { ok: false, error: 'unknown action' });
    }
  } catch (e) {
    return send(res, 400, { ok: false, error: e.message });
  }
}
