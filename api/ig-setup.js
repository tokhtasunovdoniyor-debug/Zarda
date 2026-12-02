// GET /api/ig-setup — public status of the Instagram publishing system. Never shows tokens or captions of drafts.
// Management: https://zarda.shop/admin
//   ?preview=812  — caption that the OLD channel autopost would build for channel post 812 (kept for reference).
import { redis, storeReady } from '../lib/tgstore.js';
import { buildCaption } from '../lib/instagram.js';
import { status } from '../lib/igposts.js';
import { oauthConfigured, unifiedLogin } from '../lib/igapi.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (!storeReady()) return res.status(200).json({ ok: false, database: 'not connected' });

  const preview = String(req.query?.preview || '');
  if (/^\d{1,9}$/.test(preview)) {
    const [postsRaw] = await redis([['HGETALL', 'zarda:posts']]);
    let post = null;
    for (let i = 0; i + 1 < (postsRaw || []).length; i += 2) {
      try { const p = JSON.parse(postsRaw[i + 1]); if (String(p.mid) === preview) post = p; } catch { /* skip */ }
    }
    if (!post) return res.status(404).json({ ok: false, error: `post ${preview} not found` });
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.status(200).end(buildCaption(post.caption));
  }

  const s = await status();
  return res.status(200).json({
    ok: s.instagram.connected,
    instagram: s.instagram.connected ? `@${s.instagram.username} ✓` : `not connected${s.instagram.error ? ` (${s.instagram.error})` : ''} — connect at https://zarda.shop/admin`,
    connect_button: !oauthConfigured() ? 'needs IG_APP_ID + IG_APP_SECRET in Vercel' : unifiedLogin() ? 'ready (Meta unified login, IG_CONFIG_ID set)' : 'ready (Instagram Login)',
    publishing: 'only after confirmation (panel or Telegram buttons)',
    auto_mode: s.settings.auto ? `on: ${s.settings.slots.join(', ')}, max ${s.settings.perDay}/day, confirmation ${s.settings.approval ? 'required' : 'off'}` : 'off',
    scheduler_last_run: s.cron?.at ? new Date(s.cron.at).toISOString().slice(0, 16) : 'never (set up cron-job.org → /api/ig?action=cron)',
    telegram: s.telegram ? 'ok' : 'not configured',
    ai: s.ai ? 'Claude connected' : 'templates only (no ANTHROPIC_API_KEY)',
    panel: 'https://zarda.shop/admin',
  });
}
