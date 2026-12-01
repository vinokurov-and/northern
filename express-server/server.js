// .env подгружаем первым — чтобы process.env был доступен в helpers ниже.
// Файл .env лежит в /fcsever/express-server/.env на проде (не в репо,
// в .gitignore). Содержит YANDEX_VERIFICATION, GOOGLE_VERIFICATION и др.
try { require('dotenv').config(); } catch (e) { /* dotenv optional */ }

const express = require('express')
const path = require('path');
const app = express()
const fs = require('fs'),
  http = require('http'),
  https = require('https'),
  tls = require('tls'),
  crypto = require('crypto');
// const bodyParser = require('body-parser');
// const fileUpload = require('express-fileupload');
const { openDb } = require('./db/Connect');
const multer = require('multer');
const compression = require('compression');
// sharp для генерации OG-картинок (SVG → PNG 1200×630). Lazy-require:
// если пакет не установлен — OG endpoints вернут 404, но другой код
// продолжит работать. На проде ставится отдельно через ssh npm install.
let sharp = null;
try { sharp = require('sharp'); } catch (e) { console.warn('[og] sharp not installed, /og endpoints disabled'); }

// Сжатие всех ответов (gzip/brotli по Accept-Encoding клиента). Существенно
// уменьшает размер SSR-HTML карточек матча/клуба и /sitemap.xml — особенно
// для бот-краулеров. Должно идти ПЕРВЫМ middleware, до static и роутов.
app.use(compression());

const aistella = express();
const aistellaRoot = path.resolve(__dirname, '..', 'aistella');
aistella.use(express.static(aistellaRoot));
aistella.get('/app/*', (req, res) => {
  res.sendFile(path.join(aistellaRoot, 'app', 'index.html'));
});
app.use((req, res, next) => {
  if (req.headers.host?.split(':')[0].toLowerCase() === 'aistella.ru') return aistella(req, res);
  next();
});

// Keep-alive HTTPS-агент для запросов на total-API (api.fc-sever.ru:83).
// Без него каждый /match/:id и /team/:slug делает TLS-handshake (~150-300ms).
// С keepAlive соединение переиспользуется между запросами в течение TTL.
// rejectUnauthorized: false — total использует self-signed (Let's Encrypt
// валиден, но порт 83 нестандартный, и так уже было в старом коде).
const apiKeepAliveAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: 10,
  rejectUnauthorized: false,
});

// Total-design tokens — единая система для SSR-страниц engine'а
// (`/teams`, `/team/<slug>`, `/match/:id`). Главная fc-sever.ru пока
// остаётся в legacy-стиле ФК Северного — переезд в отдельной задаче.
//
// accent — primary бренд Total. Может быть переопределён в /team/<slug>
// через team.accentColor (см. миграция 038): ФК Северный получает свой
// исторический #9055a2 как один из клубов в движке.
const TOTAL_ACCENT = '#30463B';
const TOTAL_BG = '#F5F7F5';
const TOTAL_CARD_BG = '#FFFFFF';
const TOTAL_BORDER = '#E5E7EB';
const TOTAL_TEXT = '#1F2937';
const TOTAL_TEXT_MUTED = '#6B7280';
const TOTAL_FONT_STACK = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';

// Общий header для всех SSR-страниц engine: лого fc-sever.ru слева,
// CTA «Прогнозы» справа. Sticky-top, Total-палитра. Дублирует EngineHeader
// в pages/index.js (Next), здесь чистый HTML — для /teams, /team/<slug>,
// /tournament/<slug>, /player/<slug>.
const buildEngineHeader = () => `
  <header class="engine-header">
    <div class="engine-header-inner">
      <a href="/" class="engine-logo">fc-sever.ru</a>
      <a href="/app/list" class="engine-cta">Прогнозы</a>
    </div>
  </header>
`;

// OG-картинки 1200×630 для шеров в Telegram/WhatsApp/VK. Динамически
// генерим SVG → PNG через sharp. Файловый кеш в /fcsever/og-cache/.
// При первом запросе → генерация ~50ms, потом отдаётся статикой.
const OG_CACHE_DIR = path.join(__dirname, '..', 'og-cache');
try { fs.mkdirSync(OG_CACHE_DIR, { recursive: true }); } catch {}

const escapeXml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// Шаблон OG: брендовый фон (accent), большой title по центру, мелкая
// подпись fc-sever.ru снизу. Текст auto-shrink через viewBox.
const buildOgSvg = ({ title, subtitle = 'fc-sever.ru · любительский футбол Калужской области', accent = TOTAL_ACCENT }) => {
  // Длинные названия подрезаются: ~22 символа в строку максимум при font-size 80.
  const t = String(title || '').slice(0, 80);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
    <rect width="1200" height="630" fill="${accent}"/>
    <text x="600" y="300" font-family="-apple-system,Segoe UI,Roboto,Arial,sans-serif" font-size="80" font-weight="700" fill="#FFFFFF" text-anchor="middle" dominant-baseline="middle">${escapeXml(t)}</text>
    <text x="600" y="560" font-family="-apple-system,Segoe UI,Roboto,Arial,sans-serif" font-size="24" fill="rgba(255,255,255,0.85)" text-anchor="middle">${escapeXml(subtitle)}</text>
  </svg>`;
};

const renderOgPng = async (cacheKey, { title, subtitle, accent }) => {
  if (!sharp) return null;
  const file = path.join(OG_CACHE_DIR, `${cacheKey}.png`);
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file);
  } catch {}
  const svg = buildOgSvg({ title, subtitle, accent });
  const buf = await sharp(Buffer.from(svg)).png().toBuffer();
  try { fs.writeFileSync(file, buf); } catch {}
  return buf;
};

app.get('/og/team/:slug.png', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return res.status(404).end();
  const t = await fetchTeamPage(slug);
  if (!t) return res.status(404).end();
  const accent = (t.accentColor && /^#[0-9A-Fa-f]{6}$/.test(t.accentColor)) ? t.accentColor : TOTAL_ACCENT;
  const buf = await renderOgPng(`team-${slug}`, { title: t.title, accent });
  if (!buf) return res.status(503).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/png').send(buf);
});

app.get('/og/player/:slug.png', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return res.status(404).end();
  const p = await fetchPlayer(slug);
  if (!p) return res.status(404).end();
  const buf = await renderOgPng(`player-${slug}`, { title: p.username });
  if (!buf) return res.status(503).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/png').send(buf);
});

app.get('/og/tournament/:slug.png', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) return res.status(404).end();
  const t = await fetchTournament(slug);
  if (!t) return res.status(404).end();
  const buf = await renderOgPng(`tournament-${slug}`, { title: t.name });
  if (!buf) return res.status(503).end();
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('image/png').send(buf);
});

// JSON-LD BreadcrumbList — повышает CTR в SERP (Google/Yandex показывают
// `fc-sever.ru › Команды › ФК Темп` вместо голого URL).
// items: [{name, url}] — последний элемент опционально без url (current page).
const buildBreadcrumbJsonLd = (items) => {
  const listItems = items.map((it, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    name: it.name,
    ...(it.url ? { item: it.url } : {}),
  }));
  return `<script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: listItems,
  })}</script>`;
};

// Organization JSON-LD для главной — Google понимает что это сайт-проект.
const buildOrganizationJsonLd = () => `<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Organization',
  name: 'fc-sever.ru',
  alternateName: 'GameChallenge',
  url: 'https://fc-sever.ru',
  description: 'Любительский футбол Калужской области: 341 клуб, 6 турниров, расписание, результаты, прогнозы.',
  areaServed: { '@type': 'AdministrativeArea', name: 'Калужская область' },
  sport: 'Football',
})}</script>`;

const buildEngineFooter = () => `
  <footer class="engine-footer">
    <a href="/">Главная</a> · <a href="/teams">Команды</a> · <a href="/map">Карта</a> · <a href="/sitemap.xml">sitemap</a>
  </footer>
`;

// Хелпер: общий CSS для SSR-страниц engine'а. Включает header/footer/content
// + базовые типографику и карточки. Один источник правды для /teams,
// /team/<slug>, /tournament/<slug>, /player/<slug>.
const buildEngineStyles = (accent = TOTAL_ACCENT) => `
  body { font-family: ${TOTAL_FONT_STACK}; margin: 0; padding: 0; color: ${TOTAL_TEXT}; background: ${TOTAL_BG}; line-height: 1.5; }
  .engine-header { background: ${TOTAL_CARD_BG}; border-bottom: 1px solid ${TOTAL_BORDER}; position: sticky; top: 0; z-index: 100; }
  .engine-header-inner { max-width: 960px; margin: 0 auto; padding: 12px 16px; display: flex; align-items: center; justify-content: space-between; }
  .engine-logo { color: ${accent}; text-decoration: none; font-size: 18px; font-weight: 700; }
  .engine-cta { background: ${accent}; color: #FFFFFF; text-decoration: none; padding: 8px 16px; border-radius: 8px; font-size: 14px; font-weight: 600; }
  .engine-cta:hover { opacity: 0.92; }
  .engine-content { max-width: 960px; margin: 0 auto; padding: 24px 16px; }
  .engine-footer { max-width: 960px; margin: 0 auto; padding: 24px 16px; text-align: center; color: ${TOTAL_TEXT_MUTED}; font-size: 12px; }
  .engine-footer a { color: ${accent}; text-decoration: none; margin: 0 4px; }
  h1 { font-size: 24px; margin: 0 0 8px; color: ${TOTAL_TEXT}; }
  h2 { font-size: 16px; margin: 0 0 12px; color: ${accent}; font-weight: 600; }
  .lead { color: ${TOTAL_TEXT_MUTED}; margin-bottom: 24px; font-size: 14px; }
  .card { background: ${TOTAL_CARD_BG}; border-radius: 16px; padding: 16px 20px; margin-bottom: 12px; border: 1px solid ${TOTAL_BORDER}; }
  ul.teams-list { list-style: none; padding: 0; margin: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 6px; }
  ul.teams-list a { color: ${TOTAL_TEXT}; text-decoration: none; padding: 6px 0; display: block; border-bottom: 1px solid transparent; }
  ul.teams-list a:hover { color: ${accent}; border-bottom-color: ${accent}; }
  ul { list-style: none; padding: 0; margin: 0; }
  ul li { padding: 4px 0; }
  ul li a { color: ${TOTAL_TEXT}; text-decoration: none; }
  ul li a:hover { color: ${accent}; }
`;

// Verify meta-tags для Yandex Webmaster и Google Search Console. Токены
// задаются через env (YANDEX_VERIFICATION / GOOGLE_VERIFICATION). Без env
// возвращается пустая строка — meta не выводится. Helper встраивается во все
// SSR-страницы (/match/:id, /team/:slug, /teams) — Webmaster проверяет
// верификацию на главной по умолчанию, но любой URL подтянется.
// Favicon helper — SVG ставим первым (масштабируемая иконка для Chrome/Firefox/
// Safari 14+), .ico как fallback. Yandex Webmaster в требованиях говорит «SVG
// или 120×120» — SVG закрывает.
const FAVICON_LINKS = [
  '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
  '<link rel="alternate icon" href="/favicon.ico">',
  '<link rel="apple-touch-icon" href="/favicon.svg">',
].join('\n    ');

const buildVerificationMeta = () => {
  const parts = [];
  if (process.env.YANDEX_VERIFICATION) {
    parts.push(`<meta name="yandex-verification" content="${process.env.YANDEX_VERIFICATION}">`);
  }
  if (process.env.GOOGLE_VERIFICATION) {
    parts.push(`<meta name="google-site-verification" content="${process.env.GOOGLE_VERIFICATION}">`);
  }
  return parts.join('\n    ');
};

let db;

(async () => {
  db = await openDb();
  // Safety net: миграция 004 должна быть применена через `npm run migrate`,
  // но если по какой-то причине этого не сделали — создаём таблицу лениво,
  // чтобы /c/cta-event не падал 500 на проде.
  try {
    await db.run(`CREATE TABLE IF NOT EXISTS cta_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_type TEXT NOT NULL DEFAULT 'click',
      cta_id TEXT NOT NULL,
      path TEXT,
      anon_id TEXT,
      user_agent TEXT,
      referer TEXT,
      ip_hash TEXT,
      created_at TEXT NOT NULL
    )`);
    await db.run('CREATE INDEX IF NOT EXISTS idx_cta_events_created_at ON cta_events(created_at)');
    await db.run('CREATE INDEX IF NOT EXISTS idx_cta_events_cta_id ON cta_events(cta_id)');
    await db.run('CREATE INDEX IF NOT EXISTS idx_cta_events_event_type ON cta_events(event_type)');
  } catch (e) {
    console.error('cta_events bootstrap failed:', e.message);
  }
  try {
    await db.run(`CREATE TABLE IF NOT EXISTS page_views_v2 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL,
      anon_id TEXT,
      user_agent TEXT,
      referer TEXT,
      ip_hash TEXT,
      created_at TEXT NOT NULL
    )`);
    await db.run('CREATE INDEX IF NOT EXISTS idx_page_views_v2_created_at ON page_views_v2(created_at)');
    await db.run('CREATE INDEX IF NOT EXISTS idx_page_views_v2_path ON page_views_v2(path)');
    await db.run('CREATE INDEX IF NOT EXISTS idx_page_views_v2_anon_id ON page_views_v2(anon_id)');
  } catch (e) {
    console.error('page_views_v2 bootstrap failed:', e.message);
  }
})();



const port = 443;

const dir = __dirname;

const sendFile = (template) => (req, res) => {
  const params = req.params;
  res.sendFile(path.resolve(dir, '..', 'out', template.replace(/\[\w+\]/g, (match) => params[match.slice(1, -1)])));
};

const sendPage = (template) => (req, res) => {
  const params = req.params;

  const page = fs.readFileSync(path.resolve(dir, '..', 'out', template.replace(/\[\w+\]/g, (match) => params[match.slice(1, -1)])), 'utf8');
  
  res.send(page);
};


const options = {
  // key: fs.readFileSync('./cert/private.pem'),
  // cert: fs.readFileSync('./cert/public.pem'),
  key: fs.readFileSync('/etc/letsencrypt/live/fc-sever.ru/privkey.pem'),
  cert: fs.readFileSync('/etc/letsencrypt/live/fc-sever.ru/fullchain.pem'),
  SNICallback: (servername, callback) => {
    callback(null, servername === 'aistella.ru' ? aistellaContext : fcSeverContext);
  }
};

const fcSeverContext = tls.createSecureContext({ key: options.key, cert: options.cert });
const aistellaContext = tls.createSecureContext({
  key: fs.readFileSync('/etc/letsencrypt/live/aistella.ru/privkey.pem'),
  cert: fs.readFileSync('/etc/letsencrypt/live/aistella.ru/fullchain.pem')
});

const pathMap = new Set([
  '/news',
  '/players',
  '/game',
  '/stats',
  '/add',
  '/analytics',
  '/privacy',
  '/terms'
]);


// trust proxy нужен чтобы req.ip корректно читался за reverse-proxy/CDN,
// иначе rate-limit и ip_hash будут считаться по адресу прокси.
app.set('trust proxy', true);

// JSON body для /c/cta-event и /c/page-view. Небольшой лимит — нам
// прилетают только короткие события, защищаемся от флуда.
app.use('/c/cta-event', express.json({ limit: '2kb' }));
app.use('/c/page-view', express.json({ limit: '2kb' }));

app.use('/', express.static(path.join(__dirname, '..', 'out')));

// Nextjs dynamic routing
app.get('/works/:workID', sendPage('works/[workID].html'));
app.get('/players/:player', sendPage('players/[player].html'));
app.get('/games/:gameID', sendPage('games/[gameID].html'));


app.get('/c/news', async (req, res) => {
  try {
    // VK новости были импортированы через wall.get (новые VK → старые),
    // insertion order совпадает с id, значит ORDER BY id ASC выдаёт новые VK сверху.
    // Если в будущем добавить колонку date — сортировать по ней DESC.
    const result = await db.all("SELECT * FROM news WHERE hide IS NULL OR hide = 0 ORDER BY id ASC");
    res.send({ ok: true, result });
    return;
  } catch (e) {
    res.send({ ok: false, description: e.message });
    return;
  }
});

app.get('/c/players', async (req, res) => {
  try {
    const result = await db.all("SELECT * FROM players where players.hide is null or players.hide = 0");
    res.send({ok: true, result});
    return;
  } catch (e) {
    res.send({ ok: false, description: e.message });
    return;
  }
})

// === API для данных (замена DatoCMS) ===

app.get('/c/site-settings', async (req, res) => {
  try {
    const rows = await db.all("SELECT key, value FROM site_settings");
    const settings = {};
    rows.forEach(r => { settings[r.key] = r.value; });
    // Парсим JSON-поля
    try { settings.faviconMetaTags = JSON.parse(settings.faviconMetaTags); } catch {}
    try { settings.seoMetaTags = JSON.parse(settings.seoMetaTags); } catch {}
    const socialProfiles = await db.all("SELECT profileType, url FROM social_profiles");
    res.send({ ok: true, result: { ...settings, socialProfiles } });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/games-content', async (req, res) => {
  try {
    const result = await db.all("SELECT * FROM games_content");
    result.forEach(r => { try { r.gallery = JSON.parse(r.gallery); } catch {} });
    res.send({ ok: true, result });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/games-content/:slug', async (req, res) => {
  try {
    const result = await db.get("SELECT * FROM games_content WHERE slug = ?", req.params.slug);
    if (result) {
      try { result.gallery = JSON.parse(result.gallery); } catch {}
    }
    res.send({ ok: true, result: result || null });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/works', async (req, res) => {
  try {
    const result = await db.all("SELECT id, slug, title, excerpt, coverImage FROM works");
    res.send({ ok: true, result });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/works/:slug', async (req, res) => {
  try {
    const work = await db.get("SELECT * FROM works WHERE slug = ?", req.params.slug);
    if (work) {
      try { work.gallery = JSON.parse(work.gallery); } catch {}
      if (work.gameSlug) {
        work.game = await db.get("SELECT * FROM games_content WHERE slug = ?", work.gameSlug);
        if (work.game) { try { work.game.gallery = JSON.parse(work.game.gallery); } catch {} }
      }
    }
    res.send({ ok: true, result: work || null });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/players-content', async (req, res) => {
  try {
    const result = await db.all("SELECT id, slug, title, excerpt, coverImage FROM players_content");
    res.send({ ok: true, result });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

app.get('/c/players-content/:slug', async (req, res) => {
  try {
    const result = await db.get("SELECT * FROM players_content WHERE slug = ?", req.params.slug);
    if (result) {
      try { result.gallery = JSON.parse(result.gallery); } catch {}
    }
    res.send({ ok: true, result: result || null });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

const storage = multer.memoryStorage();

const upload = multer({ storage });

app.post('/c/addNews', upload.any(), async (req, res) => {
  try {
    const { title, description, pass } = req.body;
    if (pass === 'sever') {
      const result = await db.run("INSERT INTO news (title, description) VALUES (?, ?)", title, description);

      const id = result.lastID;

      if (req.files[0]) {

        const split = req.files[0].originalname.split('.');
        const fileExtension = split[split.length - 1]
        const name = id + '.' + fileExtension;
        const url = path.join(process.cwd(), '..', 'img') + '/' + name;
        fs.writeFileSync(url, req.files[0].buffer)
        console.log(url);

        await db.run("UPDATE news SET image = ? WHERE id = ?", '/img/' + name, id);
      }

      res.send({ ok: true });
      return;
    } else {
      res.send({ ok: false })
    }
  } catch (e) {
    res.send({ ok: false, description: e.message })
    return;
  }
});

// Аналитика — просмотр кликов
app.get('/c/analytics', async (req, res) => {
  try {
    await db.run(`CREATE TABLE IF NOT EXISTS page_views (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url TEXT,
      referer TEXT,
      user_agent TEXT,
      created_at TEXT
    )`);

    const total = await db.get('SELECT COUNT(*) as count FROM page_views');
    const today = await db.get("SELECT COUNT(*) as count FROM page_views WHERE created_at >= date('now')");
    const topPages = await db.all('SELECT url, COUNT(*) as views FROM page_views GROUP BY url ORDER BY views DESC LIMIT 20');
    const recent = await db.all('SELECT url, referer, created_at FROM page_views ORDER BY id DESC LIMIT 20');

    res.send({ ok: true, result: { total: total.count, today: today.count, topPages, recent } });
  } catch (e) {
    res.send({ ok: false, description: e.message });
  }
});

// --- CTA event tracking ---
//
// Белый список допустимых cta_id. Расширяется по мере появления новых CTA.
// Соглашение по именованию: <место>_<действие>_<объект>, ASCII, без слов
// про деньги/ставки.
const ALLOWED_CTA_IDS = new Set([
  'header_forecast_button',
]);

// Гибрид: разрешаем целые семейства ad-<network>-* без перечисления каждого
// конкретного места. Точка входа — whitelist проверенных сетей; внутри сети
// добавление нового слота (home-footer → player-card → news-inline) не
// требует деплоя сервера. Случайный «ad-othernetwork-xxx» с чужого сайта
// отклоняется. Лимит длины и charset — защита от мусорных значений.
const AD_CTA_ID_RE = /^ad-(admitad|adsterra)-[a-z0-9]+(-[a-z0-9]+)*$/;
const AD_CTA_ID_MAX_LEN = 64;
const matchesAdWhitelist = (ctaId) =>
  typeof ctaId === 'string' &&
  ctaId.length <= AD_CTA_ID_MAX_LEN &&
  AD_CTA_ID_RE.test(ctaId);

// Итоговая проверка: либо точное совпадение в ALLOWED_CTA_IDS (обычные CTA),
// либо соответствие рекламному паттерну (слоты AdBlock'а).
const isAllowedCtaId = (ctaId) =>
  ALLOWED_CTA_IDS.has(ctaId) || matchesAdWhitelist(ctaId);

// view/click покрывают оба сценария: обычный CTA (header_forecast_button,
// click) и рекламный слот AdBlock (view на mount + click на делегированный
// клик внутри обёртки).
const ALLOWED_EVENT_TYPES = new Set(['click', 'view']);

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// In-memory rate-limit по IP: 20 req / 60s. Подходит для одного инстанса
// express-сервера (screen-сессия `server`). Если появится балансер/несколько
// реплик — переводим на БД или Redis.
const CTA_RATE_WINDOW_MS = 60 * 1000;
const CTA_RATE_MAX = 20;
const ctaRateBuckets = new Map();

const ctaRateLimited = (ip) => {
  const now = Date.now();
  const bucket = ctaRateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > CTA_RATE_WINDOW_MS) {
    ctaRateBuckets.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > CTA_RATE_MAX;
};

// Периодическая чистка старых бакетов, чтобы Map не рос бесконечно.
setInterval(() => {
  const cutoff = Date.now() - CTA_RATE_WINDOW_MS;
  for (const [ip, bucket] of ctaRateBuckets) {
    if (bucket.windowStart < cutoff) ctaRateBuckets.delete(ip);
  }
}, 5 * 60 * 1000).unref();

const hashIp = (ip) =>
  crypto.createHash('sha256').update(String(ip || '')).digest('hex').slice(0, 16);

const clampStr = (v, max) => {
  if (typeof v !== 'string') return null;
  return v.length > max ? v.slice(0, max) : v;
};

app.post('/c/cta-event', async (req, res) => {
  try {
    const ip = req.ip || req.connection?.remoteAddress || '';
    if (ctaRateLimited(ip)) {
      return res.status(429).send({ ok: false, description: 'rate limited' });
    }

    const body = req.body || {};
    const ctaId = typeof body.cta_id === 'string' ? body.cta_id : '';
    if (!isAllowedCtaId(ctaId)) {
      return res.status(400).send({ ok: false, description: 'unknown cta_id' });
    }
    const eventType = typeof body.event_type === 'string' && ALLOWED_EVENT_TYPES.has(body.event_type)
      ? body.event_type
      : 'click';

    const anonId = typeof body.anon_id === 'string' && UUID_V4_RE.test(body.anon_id)
      ? body.anon_id
      : null;
    const pathStr = clampStr(body.path, 512);
    const referer = clampStr(body.referer ?? req.headers.referer, 512);
    const ua = clampStr(req.headers['user-agent'], 512);

    await db.run(
      'INSERT INTO cta_events (event_type, cta_id, path, anon_id, user_agent, referer, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      eventType, ctaId, pathStr, anonId, ua, referer, hashIp(ip), new Date().toISOString()
    );

    // Beacon игнорирует тело ответа, но возвращаем 204 чтобы не тратить
    // трафик — fetch keepalive fallback тоже корректно это обработает.
    res.status(204).end();
  } catch (e) {
    res.status(500).send({ ok: false, description: e.message });
  }
});

// --- Page view tracking ---
//
// Rate-limit 60/min на IP: страниц больше чем CTA, потолок выше.
const PAGE_RATE_WINDOW_MS = 60 * 1000;
const PAGE_RATE_MAX = 60;
const pageRateBuckets = new Map();

const pageRateLimited = (ip) => {
  const now = Date.now();
  const bucket = pageRateBuckets.get(ip);
  if (!bucket || now - bucket.windowStart > PAGE_RATE_WINDOW_MS) {
    pageRateBuckets.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  bucket.count += 1;
  return bucket.count > PAGE_RATE_MAX;
};

setInterval(() => {
  const cutoff = Date.now() - PAGE_RATE_WINDOW_MS;
  for (const [ip, bucket] of pageRateBuckets) {
    if (bucket.windowStart < cutoff) pageRateBuckets.delete(ip);
  }
}, 5 * 60 * 1000).unref();

// Признаки краулеров в User-Agent: дропаем такие запросы до записи в БД,
// чтобы аналитика отражала поведение реальных пользователей.
const BOT_UA_RE = /bot|crawler|spider|crawling|yandex|googlebot|bingbot|duckduckbot|baidu|slurp|facebookexternalhit|twitterbot|telegrambot|vkshare|whatsapp|slackbot|linkedinbot|embedly|headlesschrome|phantomjs|selenium|puppeteer|playwright|curl|wget|python-requests/i;

// Путь должен начинаться с «/», без схемы/хоста. Остальное отсекаем — защита
// от подмены в теле запроса на полный URL или произвольную строку.
const PATH_RE = /^\/[^\s]*$/;

app.post('/c/page-view', async (req, res) => {
  try {
    const ip = req.ip || req.connection?.remoteAddress || '';
    if (pageRateLimited(ip)) {
      return res.status(429).send({ ok: false, description: 'rate limited' });
    }

    const ua = req.headers['user-agent'] || '';
    if (BOT_UA_RE.test(ua)) {
      // Молча принимаем и выходим: не ошибка для клиента, просто не пишем.
      return res.status(204).end();
    }

    const body = req.body || {};
    const rawPath = typeof body.path === 'string' ? body.path : '';
    if (!rawPath || !PATH_RE.test(rawPath)) {
      return res.status(400).send({ ok: false, description: 'invalid path' });
    }
    const pathStr = clampStr(rawPath, 512);

    const anonId = typeof body.anon_id === 'string' && UUID_V4_RE.test(body.anon_id)
      ? body.anon_id
      : null;
    const referer = clampStr(body.referer ?? req.headers.referer, 512);
    const uaClamped = clampStr(ua, 512);

    await db.run(
      'INSERT INTO page_views_v2 (path, anon_id, user_agent, referer, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      pathStr, anonId, uaClamped, referer, hashIp(ip), new Date().toISOString()
    );

    res.status(204).end();
  } catch (e) {
    res.status(500).send({ ok: false, description: e.message });
  }
});

app.use('/', express.static(path.join(__dirname, '..', 'out')));

app.use('/img', express.static(path.join(__dirname, '..', 'img')));

// Внутренний вызов /api/match-summary/:id на Total-API (решение A9).
// Таймаут 5s — Telegram/VK share-preview держит ~10s. Резолвится null при
// 404/ошибке, SSR отдаёт generic OG (клиент сам покажет «не найден»).
const fetchMatchSummaryRaw = (gameId) => new Promise((resolve) => {
  const apiHttps = require('https');
  const opts = {
    hostname: 'api.fc-sever.ru', port: 83, path: `/api/match-summary/${gameId}`,
    method: 'GET', timeout: 5000, agent: apiKeepAliveAgent,
    headers: { 'User-Agent': 'northern-ssr' },
  };
  const r = apiHttps.request(opts, (resp) => {
    if (resp.statusCode !== 200) return resolve(null);
    let data = '';
    resp.on('data', (c) => data += c);
    resp.on('end', () => {
      try {
        const j = JSON.parse(data);
        resolve(j && j.ok ? j.result : null);
      } catch {
        resolve(null);
      }
    });
  });
  r.on('error', () => resolve(null));
  r.on('timeout', () => { r.destroy(); resolve(null); });
  r.end();
});

// Memory-cache для /api/match-summary (guardrail в ssr-match-pages.md §6:
// SSR-страница для бота должна отдаваться < 1с p95). Парсер обновляет счета
// раз в 6ч, 5 мин stale полностью безопасны. На total уже есть 60с
// Cache-Control, но http-кеш в ноде без отдельной библиотеки не работает —
// держим Map. Размер ограничен размером выборки sitemap (тыс. матчей);
// чистим устаревшие записи при попадании.
const MATCH_SUMMARY_TTL_MS = 5 * 60 * 1000;
const matchSummaryCache = new Map();

const fetchMatchSummary = async (gameId) => {
  const key = String(gameId);
  const cached = matchSummaryCache.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < MATCH_SUMMARY_TTL_MS) {
    return cached.value;
  }
  const value = await fetchMatchSummaryRaw(gameId);
  // Кешируем даже null — чтобы 404-флуд не бил по total. ttl тот же.
  matchSummaryCache.set(key, { ts: now, value });
  // Опpортунистически чистим протухшие записи если кеш разросся.
  if (matchSummaryCache.size > 5000) {
    for (const [k, v] of matchSummaryCache) {
      if (now - v.ts >= MATCH_SUMMARY_TTL_MS) matchSummaryCache.delete(k);
    }
  }
  return value;
};

// Получение списка id матчей для генерации /sitemap.xml. Cache 1ч в памяти.
const SITEMAP_TTL_MS = 60 * 60 * 1000;
let sitemapCache = { ts: 0, value: null };
let sitemapTeamsCache = { ts: 0, value: null };
let sitemapPlayersCache = { ts: 0, value: null };
let sitemapTournamentsCache = { ts: 0, value: null };

const fetchTotalApi = (apiPath) => new Promise((resolve) => {
  const apiHttps = require('https');
  const opts = {
    hostname: 'api.fc-sever.ru', port: 83, path: apiPath,
    method: 'GET', timeout: 10000, agent: apiKeepAliveAgent,
    headers: { 'User-Agent': 'northern-ssr' },
  };
  const r = apiHttps.request(opts, (resp) => {
    if (resp.statusCode !== 200) return resolve(null);
    let data = '';
    resp.on('data', (c) => data += c);
    resp.on('end', () => {
      try {
        const j = JSON.parse(data);
        resolve(j && j.ok && Array.isArray(j.result) ? j.result : null);
      } catch {
        resolve(null);
      }
    });
  });
  r.on('error', () => resolve(null));
  r.on('timeout', () => { r.destroy(); resolve(null); });
  r.end();
});

const fetchSitemapGames = () => fetchTotalApi('/api/sitemap-games');
const fetchSitemapTeams = () => fetchTotalApi('/api/sitemap-teams');
const fetchSitemapPlayers = () => fetchTotalApi('/api/sitemap-players');
const fetchSitemapTournaments = () => fetchTotalApi('/api/sitemap-tournaments');
const fetchTeamsIndex = () => fetchTotalApi('/api/teams-index');
const fetchTeamsMap = () => fetchTotalApi('/api/teams-map');

// Кеш /map — координаты редко меняются (после backfill), 1ч.
const TEAMS_MAP_TTL_MS = 60 * 60 * 1000;
let teamsMapCache = { ts: 0, value: null };
const fetchTeamsMapCached = async () => {
  const now = Date.now();
  if (teamsMapCache.value && now - teamsMapCache.ts < TEAMS_MAP_TTL_MS) {
    return teamsMapCache.value;
  }
  const v = await fetchTeamsMap();
  if (v) teamsMapCache = { ts: now, value: v };
  return v;
};

const fetchTournamentRaw = (slug) => new Promise((resolve) => {
  const apiHttps = require('https');
  const opts = {
    hostname: 'api.fc-sever.ru', port: 83, path: `/api/tournament/${encodeURIComponent(slug)}`,
    method: 'GET', timeout: 5000, agent: apiKeepAliveAgent,
    headers: { 'User-Agent': 'northern-ssr' },
  };
  const r = apiHttps.request(opts, (resp) => {
    if (resp.statusCode !== 200) return resolve(null);
    let data = '';
    resp.on('data', (c) => data += c);
    resp.on('end', () => {
      try { const j = JSON.parse(data); resolve(j && j.ok ? j.result : null); }
      catch { resolve(null); }
    });
  });
  r.on('error', () => resolve(null));
  r.on('timeout', () => { r.destroy(); resolve(null); });
  r.end();
});

const TOURNAMENT_TTL_MS = 5 * 60 * 1000;
const tournamentCache = new Map();
const fetchTournament = async (slug) => {
  const key = String(slug);
  const cached = tournamentCache.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < TOURNAMENT_TTL_MS) return cached.value;
  const value = await fetchTournamentRaw(slug);
  tournamentCache.set(key, { ts: now, value });
  if (tournamentCache.size > 1000) {
    for (const [k, v] of tournamentCache) {
      if (now - v.ts >= TOURNAMENT_TTL_MS) tournamentCache.delete(k);
    }
  }
  return value;
};

// /api/player/<slug> на total-API для SSR /player/<slug>. Cache 5 мин.
const fetchPlayerRaw = (slug) => new Promise((resolve) => {
  const apiHttps = require('https');
  const opts = {
    hostname: 'api.fc-sever.ru', port: 83, path: `/api/player/${encodeURIComponent(slug)}`,
    method: 'GET', timeout: 5000, agent: apiKeepAliveAgent,
    headers: { 'User-Agent': 'northern-ssr' },
  };
  const r = apiHttps.request(opts, (resp) => {
    if (resp.statusCode !== 200) return resolve(null);
    let data = '';
    resp.on('data', (c) => data += c);
    resp.on('end', () => {
      try {
        const j = JSON.parse(data);
        resolve(j && j.ok ? j.result : null);
      } catch { resolve(null); }
    });
  });
  r.on('error', () => resolve(null));
  r.on('timeout', () => { r.destroy(); resolve(null); });
  r.end();
});

const PLAYER_TTL_MS = 5 * 60 * 1000;
const playerCache = new Map();
const fetchPlayer = async (slug) => {
  const key = String(slug);
  const cached = playerCache.get(key);
  const now = Date.now();
  if (cached && now - cached.ts < PLAYER_TTL_MS) return cached.value;
  const value = await fetchPlayerRaw(slug);
  playerCache.set(key, { ts: now, value });
  if (playerCache.size > 5000) {
    for (const [k, v] of playerCache) {
      if (now - v.ts >= PLAYER_TTL_MS) playerCache.delete(k);
    }
  }
  return value;
};

// /api/team/<slug> на total-API. Cache 5 мин в памяти. Возвращает null
// при 404/ошибке/таймауте — SSR отдаёт generic 404 fallback.
// Для null значений TTL отдельный, короткий (30 сек): транзиентный
// 503/timeout total-API не должен «застрять» SSR-404 на 5 минут, иначе
// бот Yandex/Google закеширует «Клуб не найден» и пометит sitemap как
// невалидный. 30с хватает чтобы не дидосить total при flood, но и
// быстро откатиться когда total ожил.
const TEAM_PAGE_TTL_MS = 5 * 60 * 1000;
const TEAM_PAGE_NULL_TTL_MS = 30 * 1000;
const teamPageCache = new Map();

const fetchTeamPageRaw = (slug) => new Promise((resolve) => {
  const apiHttps = require('https');
  const opts = {
    hostname: 'api.fc-sever.ru', port: 83, path: `/api/team/${encodeURIComponent(slug)}`,
    method: 'GET', timeout: 5000, agent: apiKeepAliveAgent,
    headers: { 'User-Agent': 'northern-ssr' },
  };
  const r = apiHttps.request(opts, (resp) => {
    if (resp.statusCode !== 200) return resolve(null);
    let data = '';
    resp.on('data', (c) => data += c);
    resp.on('end', () => {
      try {
        const j = JSON.parse(data);
        resolve(j && j.ok ? j.result : null);
      } catch {
        resolve(null);
      }
    });
  });
  r.on('error', () => resolve(null));
  r.on('timeout', () => { r.destroy(); resolve(null); });
  r.end();
});

const fetchTeamPage = async (slug) => {
  const key = String(slug);
  const cached = teamPageCache.get(key);
  const now = Date.now();
  if (cached) {
    const ttl = cached.value == null ? TEAM_PAGE_NULL_TTL_MS : TEAM_PAGE_TTL_MS;
    if (now - cached.ts < ttl) return cached.value;
  }
  const value = await fetchTeamPageRaw(slug);
  teamPageCache.set(key, { ts: now, value });
  if (teamPageCache.size > 5000) {
    for (const [k, v] of teamPageCache) {
      const ttl = v.value == null ? TEAM_PAGE_NULL_TTL_MS : TEAM_PAGE_TTL_MS;
      if (now - v.ts >= ttl) teamPageCache.delete(k);
    }
  }
  return value;
};

const escapeHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const MONTHS_RU = ['января','февраля','марта','апреля','мая','июня','июля','августа','сентября','октября','ноября','декабря'];
// Метка «🎥 N голов» у сыгранного матча с голами на видео (total, часть 3
// голов с видео). Текст дублирует total/server/src/uilts/videoGoals — другой
// runtime, три слова не выносим.
const pluralRu = (n, forms) => {
  const abs = Math.abs(Math.trunc(n));
  const mod100 = abs % 100;
  if (mod100 >= 11 && mod100 <= 14) return forms[2];
  const mod10 = abs % 10;
  if (mod10 === 1) return forms[0];
  if (mod10 >= 2 && mod10 <= 4) return forms[1];
  return forms[2];
};
const videoGoalsLabel = (n) => (n > 0 ? `🎥 ${n} ${pluralRu(n, ['гол', 'гола', 'голов'])}` : '');

const formatMatchDate = (unixSec) => {
  if (!unixSec) return '';
  const d = new Date(unixSec * 1000);
  return `${d.getDate()} ${MONTHS_RU[d.getMonth()]}`;
};

const pickLeadingPercent = (forecast, home, guest) => {
  const { home: h, guest: g, draw: d } = forecast;
  if (h >= g && h >= d) return `${h}% ставят на победу ${home}`;
  if (g >= h && g >= d) return `${g}% ставят на победу ${guest}`;
  return `${d}% ждут ничьей`;
};

// SSR-тело для bot UA (US-1 в docs/prd/ssr-match-pages.md). Инжектится
// в <div id="root">. Для людей React удалит этот HTML при первом рендере
// (createRoot имеет seamless replace, без flash). Для ботов — единственный
// текст, индексируется. Включает h1, абзац с датой/турниром/счётом, %
// прогнозов и 2 кросс-линка на соседние матчи (US-4).
const buildMatchSsrBody = (m) => {
  if (!m) return '';
  const dateStr = formatMatchDate(m.datetime);
  const isFinished = m.state === 'finished' && m.homeScore != null && m.guestScore != null;
  const score = isFinished ? `${m.homeScore}:${m.guestScore}` : '';

  const headParts = [];
  if (dateStr) headParts.push(escapeHtml(dateStr));
  if (m.tournament && m.tournament.name) headParts.push(escapeHtml(m.tournament.name));
  if (score) headParts.push(escapeHtml(score));
  // Live-state маркер для индексации (spec docs/superpowers/specs/2026-05-01-live-match-ux-design).
  // Без эмодзи — текст лучше для ранжирования.
  if (m.state === 'live' && !score) headParts.push('Матч идёт');
  const headLine = headParts.length ? `<p>${headParts.join(' · ')}</p>` : '';

  let forecastBlock = '';
  if (m.forecast && m.forecast.total >= 1) {
    const total = m.forecast.total;
    const pct = (n) => Math.round((n / total) * 100);
    const homePct = pct(m.forecast.home);
    const guestPct = pct(m.forecast.guest);
    const drawPct = pct(m.forecast.draw);
    forecastBlock = `
      <p>Прогнозы болельщиков:</p>
      <ul>
        <li>Победа ${escapeHtml(m.home)} — ${homePct}%</li>
        <li>Победа ${escapeHtml(m.guest)} — ${guestPct}%</li>
        <li>Ничья — ${drawPct}%</li>
      </ul>`;
  }

  let linksBlock = '';
  if (Array.isArray(m.siblings) && m.siblings.length > 0) {
    const items = m.siblings.map((s) => {
      const sDate = formatMatchDate(s.datetime);
      const tail = sDate ? ` (${escapeHtml(sDate)})` : '';
      return `<li><a href="/match/${s.gameId}">${escapeHtml(s.home)} — ${escapeHtml(s.guest)}</a>${tail}</li>`;
    }).join('');
    const tournamentLabel = m.tournament && m.tournament.name
      ? `Другие матчи: ${escapeHtml(m.tournament.name)}`
      : 'Другие матчи турнира';
    linksBlock = `
      <h2>${tournamentLabel}</h2>
      <ul>${items}</ul>`;
  }

  // Голы сыгранного матча с записью: у голов с видео — ссылка ?goal=N
  // (часть 2 голов с видео; та же нумерация, что в карточке).
  let goalsBlock = '';
  if (Array.isArray(m.goals) && m.goals.length > 0) {
    const items = m.goals.map((g) => {
      const text = `${g.minute}' ${g.scoreAfter} ${escapeHtml(g.team)}`;
      return g.video
        ? `<li><a href="/match/${m.gameId}?goal=${Number(g.n)}">${text} — смотреть гол</a></li>`
        : `<li>${text}</li>`;
    }).join('');
    goalsBlock = `
      <h2>Голы матча</h2>
      <ul>${items}</ul>`;
  }

  return `
    <h1>${escapeHtml(m.home)} — ${escapeHtml(m.guest)}</h1>
    ${headLine}
    ${goalsBlock}
    ${forecastBlock}
    ${linksBlock}
  `;
};

// JSON-LD SportsEvent — для upcoming и finished (решение A10, Schema.org).
const buildMatchJsonLd = (m) => {
  const statusMap = { upcoming: 'EventScheduled', live: 'EventInProgress', finished: 'EventCompleted' };
  const json = {
    '@context': 'https://schema.org',
    '@type': 'SportsEvent',
    name: `${m.home} — ${m.guest}`,
    sport: 'Football',
    url: `https://fc-sever.ru/match/${m.gameId}`,
    eventStatus: `https://schema.org/${statusMap[m.state] || 'EventScheduled'}`,
    homeTeam: { '@type': 'SportsTeam', name: m.home },
    awayTeam: { '@type': 'SportsTeam', name: m.guest },
  };
  if (m.datetime) json.startDate = new Date(m.datetime * 1000).toISOString();
  if (m.state === 'finished' && m.homeScore != null && m.guestScore != null) {
    json.homeTeamScore = m.homeScore;
    json.awayTeamScore = m.guestScore;
  }
  if (m.tournament && m.tournament.name) {
    json.superEvent = { '@type': 'SportsEvent', name: m.tournament.name };
  }
  return json;
};

// SSR-роут Tap-to-Predict (решения team-lead A1-A13). Один canonical URL
// обслуживает все три состояния матча (A3, A10): upcoming/live/finished.
// OG-image — статичный шаблон (A2), без рендеринга на лету.
app.get('/match/:gameId', async (req, res) => {
  const appHtmlPath = path.resolve(dir, '..', 'out', 'app/index.html');
  const gameId = req.params.gameId;

  if (!/^[1-9]\d*$/.test(gameId)) {
    return res.redirect(302, '/app/list');
  }

  // Логируем SSR-запросы в ту же page_views что и /app/*.
  try {
    const url = req.originalUrl;
    const referer = req.headers.referer || '';
    const ua = req.headers['user-agent'] || '';
    await db.run(
      'INSERT INTO page_views (url, referer, user_agent, created_at) VALUES (?, ?, ?, ?)',
      url, referer, ua, new Date().toISOString()
    );
  } catch {}

  let html;
  try {
    html = fs.readFileSync(appHtmlPath, 'utf-8');
  } catch {
    return res.status(500).send('App shell missing');
  }

  const m = await fetchMatchSummary(gameId);
  const canonicalUrl = `https://fc-sever.ru/match/${gameId}`;

  // ?goal=N — ссылка на конкретный гол из карточки (часть 2 голов с видео):
  // превью в мессенджере должно показывать гол, а не матч целиком.
  // canonical остаётся без параметра — одна страница в индексе.
  const goalParam = /^[1-9]\d{0,2}$/.test(String(req.query.goal || '')) ? Number(req.query.goal) : null;
  const goal = m && goalParam && Array.isArray(m.goals)
    ? m.goals.find((g) => Number(g.n) === goalParam && g.video)
    : null;
  const ogUrl = goal ? `${canonicalUrl}?goal=${goal.n}` : canonicalUrl;

  let title, description, jsonLd = '';
  if (!m) {
    // 404 от API или таймаут — generic OG, шелл всё равно отдаём, клиент
    // сам покажет «матч не найден» (MatchCardScreen fallback).
    title = 'Прогноз на матч КФЛ — GameChallenge';
    description = 'Сделай прогноз на матч Калужской футбольной лиги в один тап.';
  } else {
    const dateStr = formatMatchDate(m.datetime);
    const dateTail = dateStr ? `, ${dateStr}` : '';
    if (goal && m.homeScore != null && m.guestScore != null) {
      title = `⚽ ${goal.minute}' ${goal.scoreAfter} ${goal.team} — ${m.home} ${m.homeScore}:${m.guestScore} ${m.guest}`;
      description = `Гол на видео: ${goal.team} на ${goal.minute}-й минуте, счёт ${goal.scoreAfter}. Матч ${m.home} — ${m.guest}${dateTail}. Смотри момент в один тап.`;
    } else if (m.state === 'finished' && m.homeScore != null && m.guestScore != null) {
      title = `${m.home} ${m.homeScore}:${m.guestScore} ${m.guest}${dateTail} — GameChallenge`;
      description = `Матч ${m.home} — ${m.guest} завершён со счётом ${m.homeScore}:${m.guestScore}. Посмотри, кто угадал.`;
    } else {
      title = `${m.home} — ${m.guest}${dateTail} — Прогноз на матч`;
      const leadMsg = m.forecast && m.forecast.total >= 10
        ? pickLeadingPercent(m.forecast, m.home, m.guest)
        : 'Сделай прогноз за один тап';
      description = `${leadMsg}. ${m.home} — ${m.guest}${dateTail}.`;
    }
    jsonLd = `<script type="application/ld+json">${JSON.stringify(buildMatchJsonLd(m))}</script>`;
  }

  const metaTags = `
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${ogUrl}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="GameChallenge" />
    <meta property="og:image" content="https://fc-sever.ru/img/og/match-default.png" />
    <link rel="canonical" href="${canonicalUrl}" />
    ${FAVICON_LINKS}
    ${buildVerificationMeta()}
    ${jsonLd}
  `;

  // SSR body только для ботов (US-1, US-2 в ssr-match-pages.md). Для людей
  // SPA-shell как сейчас — никаких regressions. Bot UA-regex переиспользуем
  // тот же что и для page-views (BOT_UA_RE).
  let body = html.replace('</head>', metaTags + '</head>');
  const ua = req.headers['user-agent'] || '';
  if (m && BOT_UA_RE.test(ua)) {
    const ssrBody = buildMatchSsrBody(m);
    // <div id="root"></div> создаётся React Native Web в out/app/index.html.
    // Если в будущем структура поменяется — делаем no-op.
    body = body.replace(
      /<div id="root"><\/div>/,
      `<div id="root">${ssrBody}</div>`,
    );
  }
  res.send(body);
});

// SSR-тело для bot UA на странице клуба (PRD docs/prd/club-pages.md).
// Hero (название), 4 секции (расписание/результаты/состав/прогноз),
// внутренние ссылки на матчи. Тон без слов «прогноз/ставка» в hero —
// это сайт клуба, не букмекер (UI direction §10).
const buildTeamSsrBody = (t) => {
  if (!t) return '';
  const parts = [];
  parts.push(`<h1>${escapeHtml(t.title)}</h1>`);

  const upcoming = Array.isArray(t.upcomingMatches) ? t.upcomingMatches : [];
  if (upcoming.length > 0) {
    parts.push('<h2>Ближайшие матчи</h2>');
    const items = upcoming.map((m) => {
      const date = formatMatchDate(m.datetime);
      return `<li><a href="/match/${m.gameId}">${escapeHtml(m.home)} — ${escapeHtml(m.guest)}</a>${date ? ` (${escapeHtml(date)})` : ''}</li>`;
    }).join('');
    parts.push(`<ul>${items}</ul>`);
  }

  const past = Array.isArray(t.pastMatches) ? t.pastMatches : [];
  if (past.length > 0) {
    parts.push('<h2>Последние результаты</h2>');
    const items = past.map((m) => {
      const date = formatMatchDate(m.datetime);
      const score = (m.homeScore != null && m.guestScore != null) ? ` ${m.homeScore}:${m.guestScore}` : '';
      const video = videoGoalsLabel(Number(m.videoGoals || 0));
      return `<li><a href="/match/${m.gameId}">${escapeHtml(m.home)} —${escapeHtml(score)} ${escapeHtml(m.guest)}</a>${date ? ` (${escapeHtml(date)})` : ''}${video ? ` · ${video}` : ''}</li>`;
    }).join('');
    parts.push(`<ul>${items}</ul>`);
  }

  // «Голы команды»: матчи с голами этой команды на видео, ссылка открывает
  // карточку с плеером на первом голе (?goal=N).
  const videoGoals = Array.isArray(t.videoGoals) ? t.videoGoals : [];
  if (videoGoals.length > 0) {
    parts.push('<h2>Голы команды</h2>');
    const items = videoGoals.map((v) => {
      const date = formatMatchDate(v.datetime);
      const opponent = v.isHome ? v.guest : v.home;
      const where = v.isHome ? 'дома с' : 'в гостях с';
      const score = `${v.homeScore}:${v.guestScore}`;
      return `<li><a href="/match/${v.gameId}?goal=${Number(v.firstGoal) || 1}">${escapeHtml(where)} ${escapeHtml(opponent)} ${escapeHtml(score)} — ${escapeHtml(videoGoalsLabel(Number(v.goals || 0)))}</a>${date ? ` (${escapeHtml(date)})` : ''}</li>`;
    }).join('');
    parts.push(`<ul>${items}</ul>`);
  }

  if (Array.isArray(t.roster) && t.roster.length > 0) {
    parts.push('<h2>Состав</h2>');
    parts.push(`<ul>${t.roster.map((p) => {
      const name = typeof p === 'string' ? p : (p && p.username) || '';
      const slug = typeof p === 'object' && p ? p.publicSlug : null;
      const inner = escapeHtml(name);
      return slug
        ? `<li><a href="/player/${escapeHtml(slug)}">${inner}</a></li>`
        : `<li>${inner}</li>`;
    }).join('')}</ul>`);
  }

  if (t.tournament && t.tournament.name) {
    parts.push(`<p>Турнир: ${escapeHtml(t.tournament.name)}</p>`);
  }

  return parts.join('\n');
};

// JSON-LD SportsTeam — для индексации (Q1: addressRegion=Калужская область).
const buildTeamJsonLd = (t) => {
  const json = {
    '@context': 'https://schema.org',
    '@type': 'SportsTeam',
    name: t.title,
    sport: 'Football',
    url: `https://fc-sever.ru/team/${t.slug}`,
    location: {
      '@type': 'Place',
      address: { '@type': 'PostalAddress', addressRegion: 'Калужская область', addressCountry: 'RU' },
    },
  };
  if (t.logo && t.logo.url) {
    json.logo = `https://api.fc-sever.ru:83${t.logo.url}`;
  }
  return json;
};

// SSR-роут /team/:slug — клубные страницы, центр PRD club-pages.md.
// Один canonical URL, generic OG image, JSON-LD SportsTeam. Hero без слов
// «прогноз/ставка» (UI direction). Если slug не валиден или API 404 —
// шелл всё равно отдаём, клиент сам покажет 404 fallback с 5 random teams.
app.get('/team/:slug', async (req, res) => {
  const appHtmlPath = path.resolve(dir, '..', 'out', 'app/index.html');
  const slug = String(req.params.slug || '').toLowerCase();

  if (!/^[a-z0-9-]{1,80}$/.test(slug)) {
    return res.redirect(302, '/app/list');
  }

  try {
    const url = req.originalUrl;
    const referer = req.headers.referer || '';
    const ua = req.headers['user-agent'] || '';
    await db.run(
      'INSERT INTO page_views (url, referer, user_agent, created_at) VALUES (?, ?, ?, ?)',
      url, referer, ua, new Date().toISOString()
    );
  } catch {}

  let html;
  try {
    html = fs.readFileSync(appHtmlPath, 'utf-8');
  } catch {
    return res.status(500).send('App shell missing');
  }

  const t = await fetchTeamPage(slug);
  const canonicalUrl = `https://fc-sever.ru/team/${slug}`;

  let title, description, jsonLd = '', ogImage = 'https://fc-sever.ru/img/og/match-default.png';
  if (!t) {
    title = 'Клуб не найден — fc-sever.ru';
    description = 'Команда не найдена. Открой главную и выбери клуб из списка.';
  } else {
    title = `${t.title} — расписание и результаты — Калужская футбольная лига`;
    description = `${t.title}: расписание ближайших матчей, последние результаты, прогнозы болельщиков.`;
    jsonLd = `<script type="application/ld+json">${JSON.stringify(buildTeamJsonLd(t))}</script>`
      + buildBreadcrumbJsonLd([
        { name: 'Главная', url: 'https://fc-sever.ru/' },
        { name: 'Команды', url: 'https://fc-sever.ru/teams' },
        { name: t.title },
      ]);
    ogImage = `https://fc-sever.ru/og/team/${slug}.png`;
  }

  const metaTags = `
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${canonicalUrl}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="GameChallenge" />
    <meta property="og:image" content="${ogImage}" />
    <link rel="canonical" href="${canonicalUrl}" />
    ${FAVICON_LINKS}
    ${buildVerificationMeta()}
    ${jsonLd}
  `;

  let body = html.replace('</head>', metaTags + '</head>');
  const ua = req.headers['user-agent'] || '';
  if (t && BOT_UA_RE.test(ua)) {
    const ssrBody = buildTeamSsrBody(t);
    body = body.replace(
      /<div id="root"><\/div>/,
      `<div id="root">${ssrBody}</div>`,
    );
  }
  res.send(body);
});

// /teams — публичный индекс клубов. Discovery layer: для гостя/капитана это
// единственный entry-point из главной (без него /team/<slug> доступен только
// по прямой ссылке или поиску, который пока не индексирован). Cache 5 мин
// в памяти. Для бот-индексации SSR-список ссылок прямо в body.
const TEAMS_INDEX_TTL_MS = 5 * 60 * 1000;
let teamsIndexCache = { ts: 0, value: null };

const fetchTeamsIndexCached = async () => {
  const now = Date.now();
  if (teamsIndexCache.value && now - teamsIndexCache.ts < TEAMS_INDEX_TTL_MS) {
    return teamsIndexCache.value;
  }
  const value = await fetchTeamsIndex();
  if (value) teamsIndexCache = { ts: now, value };
  return value;
};

// SSR /tournament/<slug> — таблица + расписание турнира.
app.get('/tournament/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) {
    return res.redirect(302, '/teams');
  }
  const t = await fetchTournament(slug);
  if (!t) {
    return res.status(404).type('text/html; charset=utf-8').send(
      `<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>Турнир не найден</title></head><body><p>Турнир не найден. <a href="/">На главную</a></p></body></html>`
    );
  }
  const tableRows = (t.table || []).map((row, i) => `
    <tr>
      <td>${i + 1}</td>
      <td>${row.teamSlug ? `<a href="/team/${escapeHtml(row.teamSlug)}">${escapeHtml(row.title)}</a>` : escapeHtml(row.title)}</td>
      <td>${row.played}</td>
      <td>${row.wins}</td>
      <td>${row.draws}</td>
      <td>${row.losses}</td>
      <td>${row.goalsFor}-${row.goalsAgainst}</td>
      <td><strong>${row.points}</strong></td>
    </tr>`).join('');
  const matchLi = (m) => {
    const date = formatMatchDate(m.datetime);
    const score = (m.homeScore != null && m.guestScore != null) ? ` ${m.homeScore}:${m.guestScore}` : '';
    const video = videoGoalsLabel(Number(m.videoGoals || 0));
    return `<li><a href="/match/${m.gameId}">${escapeHtml(m.home)} —${escapeHtml(score)} ${escapeHtml(m.guest)}</a>${date ? ` (${escapeHtml(date)})` : ''}${video ? ` · ${video}` : ''}</li>`;
  };
  const upcomingHtml = (t.upcomingMatches || []).map(matchLi).join('');
  const recentHtml = (t.recentMatches || []).map(matchLi).join('');

  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(t.name)} — таблица и расписание</title>
  <meta name="description" content="${escapeHtml(t.name)}: турнирная таблица, расписание ближайших матчей, последние результаты.">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta property="og:title" content="${escapeHtml(t.name)}">
  <meta property="og:description" content="Таблица и расписание турнира.">
  <meta property="og:url" content="https://fc-sever.ru/tournament/${escapeHtml(t.slug)}">
  <meta property="og:type" content="website">
  <meta property="og:image" content="https://fc-sever.ru/og/tournament/${escapeHtml(t.slug)}.png">
  <link rel="canonical" href="https://fc-sever.ru/tournament/${escapeHtml(t.slug)}">
  ${buildBreadcrumbJsonLd([
    { name: 'Главная', url: 'https://fc-sever.ru/' },
    { name: 'Команды', url: 'https://fc-sever.ru/teams' },
    { name: t.name },
  ])}
  ${FAVICON_LINKS}
    ${buildVerificationMeta()}
  <style>${buildEngineStyles()}
    table { width: 100%; border-collapse: collapse; }
    table th, table td { padding: 6px 8px; text-align: left; font-size: 13px; border-bottom: 1px solid #E5E7EB; }
    table th { font-weight: 600; color: #6B7280; }
    table td a { color: #1F2937; text-decoration: none; }
    table td a:hover { color: #30463B; }
  </style>
</head>
<body>
  ${buildEngineHeader()}
  <main class="engine-content">
    <h1>${escapeHtml(t.name)}</h1>
    ${tableRows ? `<section class="card"><h2>Таблица</h2><table><thead><tr><th>#</th><th>Команда</th><th>И</th><th>В</th><th>Н</th><th>П</th><th>Голы</th><th>О</th></tr></thead><tbody>${tableRows}</tbody></table></section>` : ''}
    ${upcomingHtml ? `<section class="card"><h2>Ближайшие матчи</h2><ul>${upcomingHtml}</ul></section>` : ''}
    ${recentHtml ? `<section class="card"><h2>Последние результаты</h2><ul>${recentHtml}</ul></section>` : ''}
  </main>
  ${buildEngineFooter()}
</body>
</html>`;
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.type('text/html; charset=utf-8').send(html);
});

// SSR /player/<slug> — публичный профиль игрока. Виральный крючок:
// игрок шерит свою ссылку в командный чат WhatsApp/Telegram → друзья
// видят его профиль, расписание команды и могут опт-ин «Я играю» сами.
app.get('/player/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(slug)) {
    return res.redirect(302, '/teams');
  }
  const p = await fetchPlayer(slug);
  if (!p) {
    res.status(404).type('text/html; charset=utf-8').send(
      `<!DOCTYPE html><html lang="ru"><head><meta charset="UTF-8"><title>Профиль не найден</title></head><body><p>Профиль не найден. <a href="/">На главную</a></p></body></html>`
    );
    return;
  }

  const playerLine = p.teamsAsPlayer.length > 0
    ? `Играет за: ${p.teamsAsPlayer.map((t) => `<a href="/team/${escapeHtml(t.slug)}">${escapeHtml(t.title)}</a>`).join(', ')}`
    : '';
  const fanLine = p.teamsAsFan.length > 0
    ? `Болеет за: ${p.teamsAsFan.map((t) => `<a href="/team/${escapeHtml(t.slug)}">${escapeHtml(t.title)}</a>`).join(', ')}`
    : '';
  const upcomingHtml = (p.upcomingMatches || []).map((m) => {
    const date = formatMatchDate(m.datetime);
    return `<li><a href="/match/${m.gameId}">${escapeHtml(m.home)} — ${escapeHtml(m.guest)}</a>${date ? ` (${escapeHtml(date)})` : ''}${m.tournament ? ` · ${escapeHtml(m.tournament)}` : ''}</li>`;
  }).join('');

  const accuracy = p.forecastsTotal > 0
    ? Math.round((p.forecastsCorrect / p.forecastsTotal) * 100)
    : null;

  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>${escapeHtml(p.username)} — fc-sever.ru</title>
  <meta name="description" content="${escapeHtml(p.username)}: расписание команд, статистика прогнозов на матчи Калужской футбольной лиги.">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta property="og:title" content="${escapeHtml(p.username)} на fc-sever.ru">
  <meta property="og:description" content="Расписание команд и прогнозы.">
  <meta property="og:url" content="https://fc-sever.ru/player/${escapeHtml(p.publicSlug)}">
  <meta property="og:type" content="profile">
  <meta property="og:image" content="https://fc-sever.ru/og/player/${escapeHtml(p.publicSlug)}.png">
  <link rel="canonical" href="https://fc-sever.ru/player/${escapeHtml(p.publicSlug)}">
  ${buildBreadcrumbJsonLd([
    { name: 'Главная', url: 'https://fc-sever.ru/' },
    { name: 'Игроки', url: 'https://fc-sever.ru/teams' },
    { name: p.username },
  ])}
  ${FAVICON_LINKS}
    ${buildVerificationMeta()}
  <style>${buildEngineStyles()}</style>
</head>
<body>
  ${buildEngineHeader()}
  <main class="engine-content">
    <h1>${escapeHtml(p.username)}</h1>
    ${playerLine ? `<p class="lead">${playerLine}</p>` : ''}
    ${fanLine ? `<p class="lead">${fanLine}</p>` : ''}
    ${accuracy !== null ? `<section class="card"><h2>Прогнозы</h2><p>${p.forecastsTotal} прогнозов · точность ${accuracy}%</p></section>` : ''}
    ${upcomingHtml ? `<section class="card"><h2>Ближайшие матчи команд</h2><ul>${upcomingHtml}</ul></section>` : ''}
  </main>
  ${buildEngineFooter()}
</body>
</html>`;
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.type('text/html; charset=utf-8').send(html);
});

app.get('/teams', async (req, res) => {
  const teams = await fetchTeamsIndexCached();

  if (!teams) {
    return res.status(503).type('text/plain').send('Service unavailable, try again later');
  }

  // Группировка по последнему турниру. Заголовок группы кликабельный → /tournament/<slug>.
  const grouped = new Map();
  for (const t of teams) {
    if (!t || !t.slug) continue;
    const key = t.lastTournament || 'Архив';
    if (!grouped.has(key)) {
      grouped.set(key, { name: key, slug: t.lastTournamentSlug || null, list: [] });
    }
    grouped.get(key).list.push(t);
  }
  const groups = Array.from(grouped.values())
    .map((g) => ({ ...g, list: g.list.sort((a, b) => a.title.localeCompare(b.title, 'ru')) }))
    .sort((a, b) => {
      if (a.name === 'Архив') return 1;
      if (b.name === 'Архив') return -1;
      return a.name.localeCompare(b.name, 'ru');
    });

  const groupsHtml = groups.map((g) => `
    <section class="group">
      <h2>${g.slug ? `<a href="/tournament/${escapeHtml(g.slug)}" style="color:inherit;text-decoration:none;">${escapeHtml(g.name)} →</a>` : escapeHtml(g.name)}</h2>
      <ul class="teams-list">
        ${g.list.map((t) => `<li><a href="/team/${escapeHtml(t.slug)}">${escapeHtml(t.title)}</a></li>`).join('\n')}
      </ul>
    </section>
  `).join('\n');

  const total = teams.length;
  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Все команды Калужской футбольной лиги — fc-sever.ru</title>
  <meta name="description" content="Полный список ${total} футбольных клубов Калужской области: расписание, результаты, турнирные таблицы.">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta property="og:title" content="Все команды Калужской футбольной лиги">
  <meta property="og:description" content="Полный список ${total} клубов: расписание, результаты, прогнозы.">
  <meta property="og:url" content="https://fc-sever.ru/teams">
  <meta property="og:type" content="website">
  <link rel="canonical" href="https://fc-sever.ru/teams">
  ${buildBreadcrumbJsonLd([
    { name: 'Главная', url: 'https://fc-sever.ru/' },
    { name: 'Команды' },
  ])}
  ${FAVICON_LINKS}
    ${buildVerificationMeta()}
  <style>${buildEngineStyles()}</style>
</head>
<body>
  ${buildEngineHeader()}
  <main class="engine-content">
    <h1>Команды</h1>
    <p class="lead">${total} клубов Калужской области с актуальным расписанием.</p>
    ${groupsHtml.replace(/<section class="group">/g, '<section class="card">')}
  </main>
  ${buildEngineFooter()}
</body>
</html>`;

  res.setHeader('Cache-Control', 'public, max-age=300');
  res.type('text/html; charset=utf-8').send(html);
});

// Карта клубов Калужской области. Leaflet (CDN) + marker cluster. Точки
// группируются в Калуге (большинство клубов там), кликом раскрываются.
// SSR-видимый <ul> со списком городов — для краулеров без JS.
app.get('/map', async (req, res) => {
  const teams = await fetchTeamsMapCached();

  if (!teams) {
    return res.status(503).type('text/plain').send('Service unavailable, try again later');
  }

  // Группировка по городу для SSR-fallback (nojs-видимый список).
  const byCity = new Map();
  for (const t of teams) {
    if (!t || !t.slug || !t.lat || !t.lng) continue;
    const key = t.city || 'Без города';
    if (!byCity.has(key)) byCity.set(key, []);
    byCity.get(key).push(t);
  }
  const cities = Array.from(byCity.entries())
    .map(([name, list]) => ({ name, list: list.sort((a, b) => a.title.localeCompare(b.title, 'ru')) }))
    .sort((a, b) => b.list.length - a.list.length);

  const cityListHtml = cities.map((c) => `
    <section class="card">
      <h2>${escapeHtml(c.name)} <span style="color:${TOTAL_TEXT_MUTED};font-weight:400;font-size:14px;">· ${c.list.length}</span></h2>
      <ul class="teams-list">
        ${c.list.map((t) => `<li><a href="/team/${escapeHtml(t.slug)}">${escapeHtml(t.title)}</a></li>`).join('\n')}
      </ul>
    </section>
  `).join('\n');

  // JSON для клиентского Leaflet. Минимизируем — только поля для карты.
  const mapData = JSON.stringify(teams.map((t) => ({
    slug: t.slug, title: t.title, city: t.city,
    lat: t.lat, lng: t.lng,
    color: t.accentColor || TOTAL_ACCENT,
    count: t.matchesCount || 0,
  })));

  const total = teams.length;
  const html = `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8">
  <title>Карта футбольных клубов Калужской области — fc-sever.ru</title>
  <meta name="description" content="Интерактивная карта ${total} футбольных клубов Калужской области. Кликни на маркер — открой клуб.">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta property="og:title" content="Карта клубов Калужской области">
  <meta property="og:description" content="${total} футбольных клубов на одной карте.">
  <meta property="og:url" content="https://fc-sever.ru/map">
  <meta property="og:type" content="website">
  <link rel="canonical" href="https://fc-sever.ru/map">
  ${buildBreadcrumbJsonLd([
    { name: 'Главная', url: 'https://fc-sever.ru/' },
    { name: 'Карта клубов' },
  ])}
  ${FAVICON_LINKS}
  ${buildVerificationMeta()}
  <link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
  <link rel="stylesheet" href="https://unpkg.com/leaflet.markercluster@1.5.3/dist/MarkerCluster.css">
  <link rel="stylesheet" href="https://unpkg.com/leaflet.markercluster@1.5.3/dist/MarkerCluster.Default.css">
  <style>
    ${buildEngineStyles()}
    #map { width: 100%; height: 70vh; min-height: 480px; border-radius: 12px; border: 1px solid ${TOTAL_BORDER}; background: ${TOTAL_BG}; }
    .map-stats { display: flex; gap: 16px; flex-wrap: wrap; margin-bottom: 12px; font-size: 13px; color: ${TOTAL_TEXT_MUTED}; }
    .map-stats strong { color: ${TOTAL_TEXT}; font-weight: 600; }
    .map-popup-title { font-size: 14px; font-weight: 700; color: ${TOTAL_TEXT}; margin-bottom: 4px; }
    .map-popup-city { font-size: 12px; color: ${TOTAL_TEXT_MUTED}; margin-bottom: 8px; }
    .map-popup-cta { display: inline-block; padding: 6px 12px; background: ${TOTAL_ACCENT}; color: white !important; text-decoration: none; border-radius: 6px; font-size: 13px; font-weight: 600; }
    .nojs-hint { display: none; }
    .nojs .nojs-hint { display: block; }
    .nojs #map { display: none; }
  </style>
</head>
<body class="nojs">
  ${buildEngineHeader()}
  <main class="engine-content">
    <h1>Карта клубов</h1>
    <p class="lead">${total} футбольных клубов Калужской области. Кликни на маркер, чтобы открыть страницу клуба.</p>
    <div class="map-stats">
      <span><strong>${total}</strong> клубов</span>
      <span><strong>${cities.length}</strong> городов</span>
    </div>
    <div id="map" role="region" aria-label="Карта клубов"></div>
    <div class="nojs-hint">
      <p style="color:${TOTAL_TEXT_MUTED};font-size:13px;">Для отображения карты включи JavaScript. Полный список ниже.</p>
    </div>
    <h2 style="margin-top:32px;">Список по городам</h2>
    ${cityListHtml}
  </main>
  ${buildEngineFooter()}
  <script>document.body.classList.remove('nojs');</script>
  <script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
  <script src="https://unpkg.com/leaflet.markercluster@1.5.3/dist/leaflet.markercluster.js"></script>
  <script>
    (function() {
      var data = ${mapData};
      if (!window.L) return;
      // Центр: Калуга. Zoom 9 — вся область в кадре.
      var map = L.map('map', { scrollWheelZoom: false }).setView([54.5293, 36.2754], 9);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 18,
        attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      }).addTo(map);
      var cluster = L.markerClusterGroup ? L.markerClusterGroup({ maxClusterRadius: 40 }) : null;
      data.forEach(function(t) {
        var sizeFactor = Math.min(1 + Math.log(1 + t.count) / 2, 2.2);
        var icon = L.divIcon({
          className: 'club-marker',
          html: '<div style="width:' + (10 * sizeFactor) + 'px;height:' + (10 * sizeFactor) + 'px;background:' + t.color + ';border:2px solid white;border-radius:50%;box-shadow:0 2px 4px rgba(0,0,0,0.3);"></div>',
          iconSize: [16, 16],
          iconAnchor: [8, 8],
        });
        var m = L.marker([t.lat, t.lng], { icon: icon, title: t.title });
        var popup = '<div class="map-popup-title">' + escapeHtmlClient(t.title) + '</div>' +
          (t.city ? '<div class="map-popup-city">' + escapeHtmlClient(t.city) + '</div>' : '') +
          '<a class="map-popup-cta" href="/team/' + encodeURIComponent(t.slug) + '">Открыть клуб →</a>';
        m.bindPopup(popup);
        if (cluster) cluster.addLayer(m); else m.addTo(map);
      });
      if (cluster) map.addLayer(cluster);
      function escapeHtmlClient(s) {
        return String(s).replace(/[&<>"']/g, function(c) {
          return ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' })[c];
        });
      }
    })();
  </script>
</body>
</html>`;

  res.setHeader('Cache-Control', 'public, max-age=600');
  res.type('text/html; charset=utf-8').send(html);
});

// Sitemap для SEO (US-3 в ssr-match-pages.md). Cache 1ч в памяти, под
// неудачу total-API отдаём 503 (не stale 404 — пусть Yandex повторит).
app.get('/sitemap.xml', async (req, res) => {
  const now = Date.now();
  let games = sitemapCache.value;
  if (!games || now - sitemapCache.ts >= SITEMAP_TTL_MS) {
    games = await fetchSitemapGames();
    if (games) sitemapCache = { ts: now, value: games };
  }
  let teams = sitemapTeamsCache.value;
  if (!teams || now - sitemapTeamsCache.ts >= SITEMAP_TTL_MS) {
    teams = await fetchSitemapTeams();
    if (teams) sitemapTeamsCache = { ts: now, value: teams };
  }
  let players = sitemapPlayersCache.value;
  if (!players || now - sitemapPlayersCache.ts >= SITEMAP_TTL_MS) {
    players = await fetchSitemapPlayers();
    if (players) sitemapPlayersCache = { ts: now, value: players };
  }
  let tournaments = sitemapTournamentsCache.value;
  if (!tournaments || now - sitemapTournamentsCache.ts >= SITEMAP_TTL_MS) {
    tournaments = await fetchSitemapTournaments();
    if (tournaments) sitemapTournamentsCache = { ts: now, value: tournaments };
  }
  if (!games && !teams) {
    return res.status(503).type('text/plain').send('sitemap unavailable');
  }
  const datedGames = (games || []).filter((g) => g && g.datetime).slice(0, 30000);
  const gamesUrls = datedGames.map((g) => {
    const lastmod = new Date(g.datetime * 1000).toISOString().slice(0, 10);
    return `  <url><loc>https://fc-sever.ru/match/${g.id}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq></url>`;
  }).join('\n');

  // Club pages: один URL на slug, lastmod = MAX(games.datetime) per team.
  // Не теряем команды без upcoming-матчей (lastmod=null) — они индексируются
  // как «вечно-зелёные» страницы клуба, без <lastmod>.
  const teamsList = (teams || []).slice(0, 5000);
  const teamsUrls = teamsList.map((t) => {
    if (!t || !t.slug) return '';
    if (t.lastmod) {
      const lastmod = new Date(t.lastmod * 1000).toISOString().slice(0, 10);
      return `  <url><loc>https://fc-sever.ru/team/${t.slug}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq></url>`;
    }
    return `  <url><loc>https://fc-sever.ru/team/${t.slug}</loc><changefreq>monthly</changefreq></url>`;
  }).filter(Boolean).join('\n');

  const tournamentsList = (tournaments || []).slice(0, 1000);
  const tournamentsUrls = tournamentsList.map((t) => {
    if (!t || !t.slug) return '';
    if (t.lastmod) {
      const lastmod = new Date(t.lastmod * 1000).toISOString().slice(0, 10);
      return `  <url><loc>https://fc-sever.ru/tournament/${t.slug}</loc><lastmod>${lastmod}</lastmod><changefreq>daily</changefreq></url>`;
    }
    return `  <url><loc>https://fc-sever.ru/tournament/${t.slug}</loc><changefreq>weekly</changefreq></url>`;
  }).filter(Boolean).join('\n');

  const playersList = (players || []).slice(0, 5000);
  const playersUrls = playersList.map((p) => {
    if (!p || !p.slug) return '';
    if (p.lastmod) {
      const lastmod = new Date(p.lastmod * 1000).toISOString().slice(0, 10);
      return `  <url><loc>https://fc-sever.ru/player/${p.slug}</loc><lastmod>${lastmod}</lastmod><changefreq>weekly</changefreq></url>`;
    }
    return `  <url><loc>https://fc-sever.ru/player/${p.slug}</loc><changefreq>monthly</changefreq></url>`;
  }).filter(Boolean).join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://fc-sever.ru/</loc><changefreq>daily</changefreq></url>
  <url><loc>https://fc-sever.ru/teams</loc><changefreq>daily</changefreq></url>
  <url><loc>https://fc-sever.ru/map</loc><changefreq>weekly</changefreq></url>
  <url><loc>https://fc-sever.ru/app/list</loc><changefreq>daily</changefreq></url>
${teamsUrls}
${tournamentsUrls}
${playersUrls}
${gamesUrls}
</urlset>`;
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.type('application/xml').send(xml);
});

// Robots — закрываем /api/, /app/admin/ от индексации; остальное разрешаем
// явно (US-3, [NEEDS-APPROVAL] #6 в ssr-match-pages.md).
app.get('/robots.txt', (req, res) => {
  const robots = `User-agent: *
Allow: /
Disallow: /api/
Disallow: /app/admin/
Disallow: /c/

Sitemap: https://fc-sever.ru/sitemap.xml
`;
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('text/plain').send(robots);
});

// Аналитика кликов + OG-теги для /app/* роутов
app.get('/app/*', async (req, res) => {
  const appHtmlPath = path.resolve(dir, '..', 'out', 'app/index.html');

  // Логируем клик
  try {
    const url = req.originalUrl;
    const referer = req.headers.referer || '';
    const ua = req.headers['user-agent'] || '';
    await db.run(
      'INSERT INTO page_views (url, referer, user_agent, created_at) VALUES (?, ?, ?, ?)',
      url, referer, ua, new Date().toISOString()
    );
  } catch (e) {
    // Таблица может не существовать — создадим при первом обращении
    try {
      await db.run(`CREATE TABLE IF NOT EXISTS page_views (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        url TEXT,
        referer TEXT,
        user_agent TEXT,
        created_at TEXT
      )`);
    } catch (e2) {}
  }

  // SEO meta + OG-теги для всех запросов /app/*
  try {
    const html = fs.readFileSync(appHtmlPath, 'utf-8');
    let title = 'GameChallenge — Прогнозы на матчи КФЛ';
    let description = 'Делай прогнозы на матчи Калужской футбольной лиги и соревнуйся с друзьями в рейтинге!';

    // Динамические страницы: /app/page/team?id=N или /app/p/team?id=N
    const pageMatch = req.path.match(/\/app\/(?:page|p)\/(\w+)/);
    if (pageMatch && req.query.id) {
      const pageId = pageMatch[1];
      const descriptions = {
        team: 'Статистика, форма, расписание матчей и результаты.',
        game: 'Сделай прогноз на матч и соревнуйся с друзьями в рейтинге!',
        privacy: 'Политика конфиденциальности приложения GameChallenge.',
        terms: 'Пользовательское соглашение приложения GameChallenge.',
      };

      // Запрашиваем title команды/игры из API
      try {
        const apiHttp = require('https');
        const pageData = await new Promise((resolve) => {
          const postData = JSON.stringify({ pageId, id: req.query.id });
          const options = {
            hostname: 'api.fc-sever.ru', port: 83, path: '/api/page', method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) },
            timeout: 5000, agent: apiKeepAliveAgent,
          };
          const r = apiHttp.request(options, (resp) => {
            let data = '';
            resp.on('data', c => data += c);
            resp.on('end', () => { try { resolve(JSON.parse(data)); } catch { resolve(null); } });
          });
          r.on('error', () => resolve(null));
          r.on('timeout', () => { r.destroy(); resolve(null); });
          r.write(postData);
          r.end();
        });
        const pageTitle = pageData?.result?.header?.headerLeft?.props?.title;
        if (pageTitle) title = pageTitle + ' — GameChallenge';
      } catch (e) {}

      description = descriptions[pageId] || description;
    }

    const metaTags = `
      <title>${title}</title>
      <meta name="description" content="${description}" />
      <meta property="og:title" content="${title}" />
      <meta property="og:description" content="${description}" />
      <meta property="og:url" content="https://fc-sever.ru${req.originalUrl}" />
      <meta property="og:type" content="website" />
      <meta property="og:site_name" content="GameChallenge" />
      <link rel="canonical" href="https://fc-sever.ru${req.path}" />
      ${FAVICON_LINKS}
    ${buildVerificationMeta()}
    `;
    const modifiedHtml = html.replace('</head>', metaTags + '</head>');
    res.send(modifiedHtml);
  } catch (e) {
    res.sendFile(appHtmlPath);
  }
});

// Other paths, check whether to show page or 404(not found) page
app.get('*', (req, res) => {
  const p = req.path;
  if (pathMap.has(p)) res.sendFile(path.resolve(dir, '..', 'out', `${p.slice(1)}.html`));
  else res.sendFile(path.resolve(dir, '..', 'out', '404.html'));
});

https.createServer(options, app).listen(port, function () {
  console.log("Express server listening on port " + port);
});
