// Server-only: login for zarda.shop/admin.
//   ADMIN_PASSWORD        password for the panel (Vercel env, never in code)
//   ADMIN_SESSION_SECRET  optional; signing key for the session cookie (derived from the password if missing)
// Session = HttpOnly + Secure + SameSite=Strict cookie, signed with HMAC-SHA256, 7 days.
// Login attempts are limited to 10 per 15 minutes per IP.
import { redis } from './tgstore.js';
import { P } from './igstore.js';

const COOKIE = 'zadm';
const TTL = 7 * 86400;
const enc = new TextEncoder();

export const adminConfigured = () => !!process.env.ADMIN_PASSWORD;

async function hmac(data) {
  const secret = process.env.ADMIN_SESSION_SECRET || `zarda-admin:${process.env.ADMIN_PASSWORD}:${process.env.TELEGRAM_BOT_TOKEN || ''}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, enc.encode(data))).toString('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  if (x.length !== y.length) return false;
  let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).filter((p) => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
export const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '?').split(',')[0].trim();

export async function isAdmin(req) {
  if (!adminConfigured()) return false;
  const v = cookies(req)[COOKIE];
  if (!v) return false;
  const [exp, sig] = v.split('.');
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  return safeEqual(sig, await hmac(`s:${exp}`));
}

/** Returns {ok, error?, cookie?}. */
export async function login(req, password) {
  if (!adminConfigured()) return { ok: false, error: 'ADMIN_PASSWORD не задан в Vercel' };
  const ip = clientIp(req);
  const [n] = await redis([['INCR', `${P}login:${ip}`], ['EXPIRE', `${P}login:${ip}`, '900']]);
  if (n > 10) return { ok: false, error: 'Слишком много попыток. Подождите 15 минут.' };
  const a = await crypto.subtle.digest('SHA-256', enc.encode(String(password || '')));
  const b = await crypto.subtle.digest('SHA-256', enc.encode(process.env.ADMIN_PASSWORD));
  if (!safeEqual(Buffer.from(a).toString('hex'), Buffer.from(b).toString('hex'))) return { ok: false, error: 'Неверный пароль' };
  await redis([['DEL', `${P}login:${ip}`]]);
  const exp = Math.floor(Date.now() / 1000) + TTL;
  return { ok: true, cookie: `${COOKIE}=${exp}.${await hmac(`s:${exp}`)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${TTL}` };
}

export const logoutCookie = () => `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;

/** Cron: header «Authorization: Bearer <IG_CRON_SECRET>» or ?key=<IG_CRON_SECRET>. */
export function isCron(req) {
  const secret = process.env.IG_CRON_SECRET;
  if (!secret || secret.length < 16) return false;
  const h = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return safeEqual(h || String(req.query?.key || ''), secret);
}
