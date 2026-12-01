// Server-only: storage for the Instagram publishing system (posts, settings, journal) in the same Upstash Redis.
//
// Keys (prefix zarda:igp:)
//   settings            JSON   panel settings (auto mode, slots, posts per day, language, …)
//   posts               hash   postId → post JSON (see newPost)
//   byproduct           hash   productId → postId of the last PUBLISHED post (no repeats without permission)
//   seen                set    product ids already known (new-product detection)
//   log                 list   journal of every action, newest first (max 1000)
//   lock:<postId>       string publishing lock
//   clicks              hash   productId → clicks on zarda.shop/go/<productId>
//   slot:<date>T<HH:MM> string postId planned for that slot (auto mode)
import { redis } from './tgstore.js';

export const P = 'zarda:igp:';
export const TZ_OFFSET_MIN = 5 * 60; // Asia/Tashkent, UTC+5, no DST

export const STATUS = {
  draft: 'Черновик',
  pending: 'Ждёт подтверждения',
  approved: 'Подтверждён',
  publishing: 'Публикуется',
  published: 'Опубликован',
  failed: 'Ошибка',
  rejected: 'Отклонён',
  manual: 'Для ручной публикации',
};
export const ACTIVE = new Set(['draft', 'pending', 'approved', 'publishing']);

export const DEFAULT_SETTINGS = {
  auto: false,          // auto mode: the planner fills the slots by itself
  approval: true,       // auto-planned posts wait for confirmation in Telegram / panel
  slots: ['10:00', '15:00', '20:00'],
  perDay: 3,
  lang: 'ru',           // default caption language: ru | uz
  fit: 'cover',         // cover = fill 4:5 (small crop) | contain = whole photo on a light background
  maxPhotos: 6,         // photos per carousel
  ai: true,             // use Claude for caption variants when ANTHROPIC_API_KEY is set
};

const json = (s) => { try { return JSON.parse(s); } catch { return null; } };
export const pairs = (arr) => { const o = {}; for (let i = 0; i + 1 < (arr || []).length; i += 2) o[arr[i]] = arr[i + 1]; return o; };

export async function getSettings() {
  const [raw] = await redis([['GET', `${P}settings`]]);
  return { ...DEFAULT_SETTINGS, ...(json(raw) || {}) };
}

export function cleanSettings(input, current = DEFAULT_SETTINGS) {
  const s = { ...current };
  if ('auto' in input) s.auto = !!input.auto;
  if ('approval' in input) s.approval = !!input.approval;
  if ('ai' in input) s.ai = !!input.ai;
  if (input.lang === 'ru' || input.lang === 'uz') s.lang = input.lang;
  if (input.fit === 'cover' || input.fit === 'contain') s.fit = input.fit;
  if (Array.isArray(input.slots)) {
    const slots = [...new Set(input.slots.map((t) => String(t).trim()).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t)))].sort();
    if (slots.length) s.slots = slots.slice(0, 12);
  }
  const n = Number(input.perDay);
  if (Number.isInteger(n) && n >= 1 && n <= 25) s.perDay = n;
  const m = Number(input.maxPhotos);
  if (Number.isInteger(m) && m >= 1 && m <= 10) s.maxPhotos = m;
  return s;
}

export async function saveSettings(s) {
  await redis([['SET', `${P}settings`, JSON.stringify(s)]]);
  return s;
}

export function newId() {
  const rnd = globalThis.crypto.getRandomValues(new Uint8Array(4));
  return `p${Date.now().toString(36)}${Array.from(rnd, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function getPost(id) {
  const [raw] = await redis([['HGET', `${P}posts`, id]]);
  return json(raw);
}

export async function savePost(post) {
  post.updatedAt = Date.now();
  await redis([['HSET', `${P}posts`, post.id, JSON.stringify(post)]]);
  return post;
}

export async function allPosts() {
  const [raw] = await redis([['HGETALL', `${P}posts`]]);
  return Object.values(pairs(raw)).map(json).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
}

/** productId → published post id (only published posts block repeats). */
export async function publishedMap() {
  const [raw] = await redis([['HGETALL', `${P}byproduct`]]);
  return pairs(raw);
}

/** Journal entry. type: draft|approve|reject|publish|error|settings|login|oauth|cron|telegram|… */
export async function log(type, text, extra = {}) {
  const entry = JSON.stringify({ at: Date.now(), type, text: String(text).slice(0, 500), ...extra });
  try { await redis([['LPUSH', `${P}log`, entry], ['LTRIM', `${P}log`, '0', '999']]); } catch (e) { console.error('igp log failed:', e.message); }
}

export async function readLog(n = 200) {
  const [raw] = await redis([['LRANGE', `${P}log`, '0', String(Math.min(n, 1000) - 1)]]);
  return (raw || []).map(json).filter(Boolean);
}

/** Lock so that two runs (cron + Telegram button + panel) never publish the same post twice. */
export async function lock(key, seconds = 240) {
  const [r] = await redis([['SET', `${P}lock:${key}`, '1', 'NX', 'EX', String(seconds)]]);
  return r === 'OK';
}
export async function unlock(key) { await redis([['DEL', `${P}lock:${key}`]]); }

// ---- Tashkent time helpers ----------------------------------------------------------
/** {date:'2026-12-01', hm:'15:00', hour:15, dow:1} for a timestamp in Tashkent time. */
export function local(ts = Date.now()) {
  const d = new Date(ts + TZ_OFFSET_MIN * 60_000);
  const iso = d.toISOString();
  return { date: iso.slice(0, 10), hm: iso.slice(11, 16), hour: d.getUTCHours(), month: d.getUTCMonth() + 1, dow: d.getUTCDay() };
}
/** Timestamp of date 'YYYY-MM-DD' + 'HH:MM' in Tashkent. */
export function at(date, hm) {
  return Date.parse(`${date}T${hm}:00Z`) - TZ_OFFSET_MIN * 60_000;
}
export function fmtLocal(ts) {
  if (!ts) return '—';
  const l = local(ts);
  return `${l.date.split('-').reverse().join('.')} ${l.hm}`;
}
