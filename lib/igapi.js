// Server-only: official Instagram Graph API (Instagram API with Instagram Login, graph.instagram.com).
// No browser automation, no unofficial endpoints.
//
// Connection (one of):
//   • Meta OAuth from the panel (recommended): env IG_APP_ID + IG_APP_SECRET; the panel's «Подключить Instagram»
//     sends you to instagram.com, the returned long-lived token is stored ENCRYPTED in Redis (AES-256-GCM).
//     Redirect URI to register in the Meta app: https://zarda.shop/ig/oauth
//   • env IG_ACCESS_TOKEN (long-lived token made by hand) — fallback.
// Scopes: instagram_business_basic, instagram_business_content_publish, instagram_business_manage_insights.
// The token is refreshed by itself once a week (long-lived tokens live 60 days).
import { redis } from './tgstore.js';
import { P } from './igstore.js';

const API = 'https://graph.instagram.com/v23.0';
export const SITE = 'https://zarda.shop';
export const OAUTH_REDIRECT = `${SITE}/ig/oauth`;
export const SCOPES = ['instagram_business_basic', 'instagram_business_content_publish', 'instagram_business_manage_insights'];
const REFRESH_AFTER_MS = 7 * 86400_000;
const TOKEN_KEY = `${P}token`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const json = (s) => { try { return JSON.parse(s); } catch { return null; } };

export const oauthConfigured = () => !!(process.env.IG_APP_ID && process.env.IG_APP_SECRET);

// ---- encryption of the stored token -------------------------------------------------
async function aesKey() {
  const secret = process.env.IG_TOKEN_KEY || process.env.IG_APP_SECRET || process.env.ADMIN_SESSION_SECRET || '';
  if (!secret) throw new Error('нет ключа шифрования (IG_TOKEN_KEY или IG_APP_SECRET)');
  const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`zarda-ig-token:${secret}`));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
const b64 = (buf) => Buffer.from(buf).toString('base64');
async function encrypt(text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(), new TextEncoder().encode(text));
  return `${b64(iv)}.${b64(ct)}`;
}
async function decrypt(s) {
  const [iv, ct] = String(s).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(iv, 'base64') }, await aesKey(), Buffer.from(ct, 'base64'));
  return new TextDecoder().decode(pt);
}

// ---- HTTP ---------------------------------------------------------------------------
export class IgError extends Error {
  constructor(message, { code, subcode, status } = {}) { super(message); this.code = code; this.subcode = subcode; this.status = status; }
}

/** Human-readable Russian hint for common Graph API errors. */
export function explain(e) {
  const c = e?.code;
  if (c === 190) return 'токен Instagram недействителен или истёк — переподключите Instagram в панели';
  if (c === 10 || c === 200) return 'нет разрешения — при подключении нужно дать доступ к публикации контента';
  if (c === 4 || c === 17 || c === 32 || c === 613) return 'превышен лимит запросов Instagram — попробуем позже';
  if (c === 9 || e?.subcode === 2207042) return 'достигнут дневной лимит публикаций Instagram';
  if (c === 36003 || e?.subcode === 2207009) return 'неподходящее соотношение сторон фото';
  if (e?.subcode === 2207052 || e?.subcode === 2207026) return 'Instagram не смог скачать фото по ссылке';
  return e?.message || String(e);
}

export async function ig(path, { method = 'GET', params = {}, token, timeout = 20000 } = {}) {
  const url = new URL(path.startsWith('http') ? path : `${API}/${path.replace(/^\//, '')}`);
  const body = new URLSearchParams({ ...params, ...(token ? { access_token: token } : {}) });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = method === 'GET'
      ? await fetch(`${url}${url.search ? '&' : '?'}${body}`, { signal: ctrl.signal })
      : await fetch(url, { method, body, signal: ctrl.signal });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.error || data.error_message) {
      const e = data.error || {};
      throw new IgError(`${e.message || data.error_message || `http ${r.status}`}${e.code ? ` (code ${e.code}${e.error_subcode ? `/${e.error_subcode}` : ''})` : ''}`,
        { code: e.code ?? data.code, subcode: e.error_subcode, status: r.status });
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new IgError('Instagram не ответил вовремя (timeout)');
    throw e;
  } finally { clearTimeout(timer); }
}

// ---- token --------------------------------------------------------------------------
async function readStored() {
  const [raw] = await redis([['GET', TOKEN_KEY]]);
  const saved = json(raw);
  if (!saved?.enc) return null;
  try { return { ...saved, t: await decrypt(saved.enc) }; } catch { return null; }
}

async function store({ token, userId, username, source, expiresIn }) {
  const enc = await encrypt(token);
  const rec = { enc, at: Date.now(), userId: String(userId || ''), username: username || '', source, exp: expiresIn ? Date.now() + expiresIn * 1000 : null,
    env: source === 'env' ? String(process.env.IG_ACCESS_TOKEN || '').slice(-12) : undefined };
  await redis([['SET', TOKEN_KEY, JSON.stringify(rec)]]);
  return rec;
}

/** {token, userId, username, source} or null when Instagram is not connected. Refreshes weekly. */
export async function igAuth() {
  const envToken = process.env.IG_ACCESS_TOKEN || '';
  let saved = await readStored();
  // A stored copy of an env token is dropped when the env token changes.
  if (saved?.source === 'env' && saved.env !== envToken.slice(-12)) saved = null;
  if (!saved && envToken) saved = { t: envToken, at: 0, source: 'env' };
  if (!saved) return null;
  let token = saved.t;
  if (Date.now() - (saved.at || 0) > REFRESH_AFTER_MS) {
    try {
      const d = await ig('https://graph.instagram.com/refresh_access_token', { params: { grant_type: 'ig_refresh_token' }, token });
      if (d.access_token) {
        token = d.access_token;
        saved = { ...saved, ...(await store({ token, userId: saved.userId, username: saved.username, source: saved.source, expiresIn: d.expires_in })), t: token };
      }
    } catch (e) { console.error('ig token refresh failed:', e.message); }
  }
  let { userId, username } = saved;
  if (!userId) {
    const me = await ig('me', { params: { fields: 'user_id,username' }, token });
    userId = me.user_id; username = me.username;
  }
  return { token, userId: String(userId), username, source: saved.source, refreshedAt: saved.at || null, expiresAt: saved.exp || null };
}

export async function disconnect() { await redis([['DEL', TOKEN_KEY]]); }

// ---- OAuth (Instagram Login) ----------------------------------------------------------
export function authorizeUrl(state) {
  const u = new URL('https://www.instagram.com/oauth/authorize');
  u.search = new URLSearchParams({
    enable_fb_login: '0', force_authentication: '1', client_id: process.env.IG_APP_ID,
    redirect_uri: OAUTH_REDIRECT, response_type: 'code', scope: SCOPES.join(','), state,
  }).toString();
  return u.toString();
}

/** Exchanges the OAuth code → short token → long-lived token; checks the account type; stores it encrypted. */
export async function finishOAuth(code) {
  const short = await ig('https://api.instagram.com/oauth/access_token', {
    method: 'POST',
    params: { client_id: process.env.IG_APP_ID, client_secret: process.env.IG_APP_SECRET, grant_type: 'authorization_code', redirect_uri: OAUTH_REDIRECT, code },
  });
  const long = await ig('https://graph.instagram.com/access_token', {
    params: { grant_type: 'ig_exchange_token', client_secret: process.env.IG_APP_SECRET }, token: short.access_token,
  });
  const me = await ig('me', { params: { fields: 'user_id,username,account_type' }, token: long.access_token });
  if (me.account_type && !['BUSINESS', 'MEDIA_CREATOR'].includes(me.account_type)) {
    throw new IgError(`аккаунт @${me.username} — не профессиональный (${me.account_type}). Переключите его на Business или Creator`);
  }
  await store({ token: long.access_token, userId: me.user_id, username: me.username, source: 'oauth', expiresIn: long.expires_in });
  return me;
}

// ---- checks -------------------------------------------------------------------------
/** Instagram downloads photos itself, so each URL must be public HTTPS and return a JPEG. */
export async function checkImageUrl(url) {
  if (!/^https:\/\//.test(url)) return `не HTTPS: ${url}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(url, { method: 'GET', signal: ctrl.signal, headers: { Range: 'bytes=0-1023' } });
    const type = r.headers.get('content-type') || '';
    if (!(r.ok || r.status === 206)) return `фото недоступно (HTTP ${r.status})`;
    if (!/image\/jpe?g/.test(type)) return `не JPEG (${type || 'нет типа'})`;
    try { await r.body?.cancel(); } catch { /* ignore */ }
    return null;
  } catch (e) {
    return `фото не загрузилось: ${e.name === 'AbortError' ? 'timeout' : e.message}`;
  } finally { clearTimeout(timer); }
}

export async function publishingQuota(auth) {
  try {
    const d = await ig(`${auth.userId}/content_publishing_limit`, { params: { fields: 'quota_usage,config' }, token: auth.token });
    const x = d.data?.[0] || {};
    return { used: x.quota_usage ?? null, total: x.config?.quota_total ?? null };
  } catch { return null; }
}

async function waitReady(id, token, { tries = 15, delay = 2000 } = {}) {
  for (let i = 0; i < tries; i++) {
    const s = await ig(id, { params: { fields: 'status_code,status' }, token });
    if (s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new IgError(`Instagram не обработал медиа: ${s.status || s.status_code}`);
    await sleep(delay);
  }
  throw new IgError('Instagram слишком долго обрабатывает медиа — попробуйте ещё раз позже');
}

/**
 * Publishes one photo, a carousel (2–10 photos) or a Reels video. Returns {id, permalink, creationId}.
 * images: public HTTPS JPEG urls (already 4:5 / 1080×1350).
 */
export async function publishMedia(auth, { images = [], videoUrl = null, caption = '' }) {
  const { token, userId } = auth;
  let creation;
  if (videoUrl) {
    creation = (await ig(`${userId}/media`, { method: 'POST', params: { media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: 'true' }, token })).id;
    await waitReady(creation, token, { tries: 25, delay: 2000 });
  } else if (images.length === 1) {
    creation = (await ig(`${userId}/media`, { method: 'POST', params: { image_url: images[0], caption }, token })).id;
    await waitReady(creation, token);
  } else if (images.length >= 2) {
    const children = [];
    for (const url of images.slice(0, 10)) {
      const id = (await ig(`${userId}/media`, { method: 'POST', params: { image_url: url, is_carousel_item: 'true' }, token })).id;
      children.push(id);
    }
    for (const id of children) await waitReady(id, token, { tries: 8, delay: 1500 });
    creation = (await ig(`${userId}/media`, { method: 'POST', params: { media_type: 'CAROUSEL', children: children.join(','), caption }, token })).id;
    await waitReady(creation, token);
  } else {
    throw new IgError('нет фото для публикации');
  }
  const published = await ig(`${userId}/media_publish`, { method: 'POST', params: { creation_id: creation }, token });
  let permalink = '';
  try { permalink = (await ig(published.id, { params: { fields: 'permalink' }, token })).permalink || ''; } catch { /* optional */ }
  return { id: published.id, permalink, creationId: creation };
}

/** Insights of one published media. Metrics that the API refuses for this media type are skipped. */
export async function mediaInsights(auth, mediaId) {
  const want = ['reach', 'views', 'likes', 'comments', 'saved', 'shares', 'total_interactions'];
  const out = {};
  const read = (d) => (d.data || []).forEach((m) => { out[m.name] = m.values?.[0]?.value ?? m.total_value?.value ?? null; });
  try {
    read(await ig(`${mediaId}/insights`, { params: { metric: want.join(',') }, token: auth.token }));
  } catch {
    for (const m of want) {
      try { read(await ig(`${mediaId}/insights`, { params: { metric: m }, token: auth.token })); } catch { /* not available */ }
    }
  }
  return { ...out, at: Date.now() };
}
