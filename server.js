import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname);
const ICONS_DIR = path.resolve(ROOT_DIR, 'icons');

const app = express();
app.disable('x-powered-by');

const envPort = Number(process.env.PORT);
const nginxPort = Number(process.env.NGINX_PORT);
const PORT =
  envPort && envPort !== nginxPort
    ? envPort
    : Number(process.env.DEFAULT_APP_PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

// Explicit allowlist of public root-level assets
const ALLOWED_ROOT_FILES = new Set([
  'index.html',
  'manifest.webmanifest',
  'sw.js',
  'mytimesheet-brand-sheet.png',
  'mytimesheet-logo-compact-dark.svg',
  'mytimesheet-logo-compact.svg',
  'mytimesheet-logo-mono-black.svg',
  'mytimesheet-logo-mono-white.svg',
  'mytimesheet-logo-on-dark.svg',
  'mytimesheet-logo-primary.svg',
  'mytimesheet-symbol-dark.svg',
  'mytimesheet-symbol.svg',
]);

// Security response headers (keep framing allowed for the preview iframe)
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

function setAssetHeaders(res, filePath) {
  if (filePath.endsWith('.webmanifest')) {
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
  } else if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
    res.setHeader('Cache-Control', 'no-cache');
  }
}

function sendSafeFile(res, baseDir, resolvedPath) {
  if (!resolvedPath.startsWith(baseDir + path.sep)) {
    return res.status(404).end();
  }
  setAssetHeaders(res, resolvedPath);
  return res.sendFile(resolvedPath, (err) => {
    if (err && !res.headersSent) {
      res.status(err.statusCode === 404 ? 404 : 500).end();
    }
  });
}

const TAKWIM_STATES = {
  'MY-SLG': 'selangor',
  'MY-KUL': 'kuala-lumpur',
  'MY-PJY': 'wp-putrajaya',
  'MY-JHR': 'johor',
  'MY-PNG': 'pulau-pinang',
  'MY-PRK': 'perak',
  'MY-MLK': 'melaka',
  'MY-NSN': 'negeri-sembilan',
  'MY-PHG': 'pahang',
  'MY-KDH': 'kedah',
  'MY-PLS': 'perlis',
  'MY-KTN': 'kelantan',
  'MY-TRG': 'terengganu',
  'MY-SBH': 'sabah',
  'MY-SWK': 'sarawak',
  'MY-LBN': 'wp-labuan',
  'MY-FED': 'federal',
};
const TAKWIM_CACHE = new Map();
const TAKWIM_TTL_MS = 6 * 60 * 60 * 1000;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function cleanHolidayName(val) {
  return typeof val === 'string'
    ? val.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 140)
    : '';
}

app.get('/api/takwim', async (req, res) => {
  const rawState = String(req.query.state || 'MY-SLG').toUpperCase();
  const slug = Object.prototype.hasOwnProperty.call(TAKWIM_STATES, rawState)
    ? TAKWIM_STATES[rawState]
    : null;
  if (!slug) {
    return res.status(400).json({ error: 'Invalid state code' });
  }

  const rawYear = req.query.year !== undefined ? String(req.query.year) : String(new Date().getFullYear());
  if (!/^\d{4}$/.test(rawYear)) {
    return res.status(400).json({ error: 'Invalid year' });
  }
  const year = Number(rawYear);
  if (year < 2020 || year > 2035) {
    return res.status(400).json({ error: 'Year out of supported range' });
  }

  const cacheKey = `${rawState}:${year}`;
  const cached = TAKWIM_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.ts < TAKWIM_TTL_MS) {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json(cached.payload);
  }

  const upstreamUrl =
    slug === 'federal'
      ? `https://mycal-api.huijun00100101.workers.dev/v1/holidays?year=${year}&type=federal`
      : `https://mycal-api.huijun00100101.workers.dev/v1/holidays?year=${year}&state=${encodeURIComponent(slug)}`;

  try {
    const upstream = await fetch(upstreamUrl, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });
    if (!upstream.ok) {
      return res.status(upstream.status === 404 ? 404 : 502).json({
        error: upstream.status === 404 ? 'No takwim data for requested year' : 'Takwim upstream unavailable',
      });
    }
    const json = await upstream.json();
    const list = Array.isArray(json && json.data) ? json.data : [];
    const holidays = {};
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      if (item.isPublicHoliday === false) continue;
      const iso = typeof item.date === 'string' ? item.date.trim() : '';
      if (!ISO_DATE_RE.test(iso)) continue;
      const ms = cleanHolidayName(item.name && (item.name.ms || item.name.en));
      const en = cleanHolidayName(item.name && (item.name.en || item.name.ms));
      if (!ms && !en) continue;
      const type = cleanHolidayName(item.type || 'public').slice(0, 32);
      if (!holidays[iso]) {
        holidays[iso] = { ms: ms || en, en: en || ms, type };
      } else if (!holidays[iso].ms.includes(ms)) {
        holidays[iso].ms = cleanHolidayName(`${holidays[iso].ms} & ${ms}`);
        holidays[iso].en = cleanHolidayName(`${holidays[iso].en} & ${en}`);
      }
    }

    const payload = {
      state: rawState,
      slug,
      year,
      source: 'Malaysia Calendar Takwim (mycal-api)',
      fetchedAt: new Date().toISOString(),
      count: Object.keys(holidays).length,
      holidays,
    };
    if (TAKWIM_CACHE.size >= 64) {
      const oldestKey = TAKWIM_CACHE.keys().next().value;
      if (oldestKey) TAKWIM_CACHE.delete(oldestKey);
    }
    TAKWIM_CACHE.set(cacheKey, { ts: Date.now(), payload });
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.json(payload);
  } catch {
    return res.status(502).json({ error: 'Takwim upstream unavailable' });
  }
});

app.use((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return res.status(405).end();
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(req.path || '/');
  } catch {
    return res.status(400).end();
  }

  // Reject null bytes, backslashes, and traversal segments
  if (
    decodedPath.includes('\0') ||
    decodedPath.includes('\\') ||
    decodedPath.split('/').some((seg) => seg === '..' || (seg.startsWith('.') && seg !== ''))
  ) {
    return res.status(404).end();
  }

  const normalizedPath = path.posix.normalize(decodedPath);

  if (normalizedPath === '/' || normalizedPath === '/index.html') {
    return sendSafeFile(res, ROOT_DIR, path.resolve(ROOT_DIR, 'index.html'));
  }

  if (normalizedPath.startsWith('/icons/')) {
    const iconName = normalizedPath.slice('/icons/'.length);
    if (!iconName || iconName.includes('/')) {
      return res.status(404).end();
    }
    const resolvedIcon = path.resolve(ICONS_DIR, iconName);
    return sendSafeFile(res, ICONS_DIR, resolvedIcon);
  }

  const rootFile = normalizedPath.slice(1);
  if (ALLOWED_ROOT_FILES.has(rootFile)) {
    return sendSafeFile(res, ROOT_DIR, path.resolve(ROOT_DIR, rootFile));
  }

  // SPA fallback only for extensionless navigation paths
  if (!path.posix.extname(normalizedPath)) {
    return sendSafeFile(res, ROOT_DIR, path.resolve(ROOT_DIR, 'index.html'));
  }

  return res.status(404).end();
});

const server = app.listen(PORT, HOST, () => {
  console.log(`MYTIMESHEET server running at http://${HOST}:${PORT}`);
});

server.on('error', (err) => {
  console.error('Failed to start MYTIMESHEET server:', err);
  process.exit(1);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
