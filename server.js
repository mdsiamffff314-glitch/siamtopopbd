const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const os = require('os');
const shop2topupTest = require('./shop2topup-test');
const shop2topupSimOrders = new Map();

const GH_TOKEN = process.env['FFX-G'] || process.env.FFX_G || '';
const GH_REPO = (process.env['FFX-REPO'] || process.env.FFX_REPO || process.env.RENDER_GIT_REPO_SLUG || '').trim();
const GH_BRANCH = (process.env['FFX-BRANCH'] || process.env.FFX_BRANCH || 'ffx-data').trim();
const GH_API = (process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/$/, '');
const GH_DIR = 'ffx-data';
const USE_GH = !!GH_TOKEN;

const PORT = process.env.PORT || 3000;
const ROOT_DIR = __dirname;

const ADMIN_PASSWORD = process.env['FFX-PASS'] || process.env.FFX_PASS || '';
// Runtime cache only. Wallet balances are stored in Firestore, not Render's ephemeral disk.
const DATA_DIR = path.join(os.tmpdir(), 'siamtopup-runtime-data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const WALLET_FILE = path.join(DATA_DIR, 'wallet-ledger.json');
const FIREBASE_PROJECT_ID = 'siam-123fd';
let firebaseCerts = null, firebaseCertExpiry = 0;
let walletFirestore = null;

function getWalletFirestore() {
  if (walletFirestore) return walletFirestore;
  let serviceAccount;
  const keyFile = String(process.env.FIREBASE_SERVICE_ACCOUNT_FILE || '').trim();
  const keyJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  try {
    if (keyFile) serviceAccount = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    else if (keyJson) serviceAccount = JSON.parse(keyJson);
    else throw new Error('Render-এ Firebase service account Secret File সেট করা নেই');
  } catch (e) {
    throw new Error('Firebase service account key পড়া যাচ্ছে না: ' + e.message);
  }
  if (!serviceAccount || serviceAccount.project_id !== FIREBASE_PROJECT_ID) {
    throw new Error('Firebase service account ভুল Project-এর। siam-123fd Project-এর key ব্যবহার করুন।');
  }
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      projectId: FIREBASE_PROJECT_ID
    });
  }
  walletFirestore = admin.firestore();
  return walletFirestore;
}

function normalizeWalletLedger(value) {
  const x = value && typeof value === 'object' ? value : {};
  return {
    deposits: Array.isArray(x.deposits) ? x.deposits : [],
    orders: Array.isArray(x.orders) ? x.orders : []
  };
}
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon'
};

const BLOCKED_NAMES = new Set(['server.js', 'package.json', 'package-lock.json', 'admin.html']);

const DEFAULT_PACKAGES = [
  { label: '200 FF LIKE- প্রতিদিন ১ আইডিতে ১বার', name: '200 FF LIKE', price: 30 },
  { label: '3000 FF LIKE- 15 দিন এ পাবেন', name: '3000 FF LIKE', price: 450 },
  { label: '6000 FF LIKE- 30 দিন এ পাবেন', name: '6000 FF LIKE', price: 900 },
  { label: '12000 FF LIKE- 60 দিন এ পাবেন', name: '12000 FF LIKE', price: 1800 }
];

const DEFAULT_BANNERS = ['default:Banner 1.jpg', 'default:Banner 2.jpg', 'default:Banner 3.jpg'];
const DEFAULT_QUICK = [
  { label: 'Telegram', url: '' },
  { label: 'Join Group', url: '' },
  { label: 'YouTube', url: '' }
];
const MAX_BANNERS = 10;

const PRODUCTS = [
  { key: 'ff',  view: 'ffView',  hash: 'ff-likes',         grid: 'pkGrid',    img: 'ffBanner' },
  { key: 'uid', view: 'uidView', hash: 'uid-topup',        grid: 'uidPkGrid', img: 'uid' },
  { key: 'wm',  view: 'wmView',  hash: 'weekly-monthly',   grid: 'wmPkGrid',  img: 'wm' },
  { key: 'wl',  view: 'wlView',  hash: 'weekly-lite',      grid: 'wlPkGrid',  img: 'wl' },
  { key: 'lu',  view: 'luView',  hash: 'level-up-pass',    grid: 'luPkGrid',  img: 'lu' },
  { key: 'in',  view: 'inView',  hash: 'indonesia-server', grid: 'inPkGrid',  img: 'in' },
  { key: 'uc',  view: 'ucView',  hash: 'uid-checker',      grid: null,        img: 'uc' }
];

const IMAGES = {
  logo:     { file: 'Main logo.jpg',          prefix: 'logo' },
  ffBanner: { file: 'FF LIKES.jpg',           prefix: 'ff-banner' },
  uid:      { file: 'UID TOPUP (BD).jpg',     prefix: 'img-uid' },
  wm:       { file: 'WEEKLYMONTHLY.jpg',      prefix: 'img-wm' },
  wl:       { file: 'WEEKLY LITE.jpg',        prefix: 'img-wl' },
  lu:       { file: 'LEVEL UP PASS.jpg',      prefix: 'img-lu' },
  in:       { file: 'INDONESIA SERVER.jpg',   prefix: 'img-in' },
  uc:       { file: 'uid checker.jpg',        prefix: 'img-uc' },
  pop:      { file: 'Notification.jpg',       prefix: 'img-pop' }
};
const IMG_KEYS = Object.keys(IMAGES);

const TEXTS = [
  { id: 'siteName', label: 'Website name', def: 'SIAM TOP UP FF', max: 40 },
  { id: 'sec1', label: 'Home section title (top)', def: 'FREE FIRE TOPUP', max: 60, wrap: ['<em>', '</em>'] },
  { id: 'sec2', label: 'Home section title (UID Checker)', def: 'UID CHECKER', max: 60, wrap: ['<em>', '</em>'] },
  { id: 'pop', label: 'Popup message', def: 'সবথেকে কম দামে টপ করার জন্য সেরা ওয়েবসাইট\n১০০% বিশ্বস্ত ও দ্রুত ডেলিভারিতে\nঅর্ডার করুন নিশ্চিন্তে 🥰', max: 400, multi: true },
  { id: 'hours', label: 'Support hours', def: 'সকাল ৮টা থেকে রাত ১২টা', max: 60 },
  { id: 'warn', label: 'Footer warning', def: '১৮ বছরের নিচে অভিভাবকের অনুমতি ছাড়া অর্ডার করা সম্পূর্ণ নিষিদ্ধ।', max: 300, multi: true },
  { id: 'dlTitle', label: 'App download title', def: 'DOWNLOAD OUR MOBILE APP', max: 60 },
  { id: 'playUrl', label: 'Google Play link', def: '', max: 300, url: true }
];

function emptyCfg() { return { logo: null, ffBanner: null, banners: null, quick: null, images: null, prod: null, texts: null }; }
let config = emptyCfg();
function imgGet(c, k) { return (k === 'logo' || k === 'ffBanner') ? c[k] : ((c.images && c.images[k]) || null); }
function imgSet(next, k, v) {
  if (k === 'logo' || k === 'ffBanner') { next[k] = v; return; }
  const m = Object.assign({}, next.images || {});
  if (v) m[k] = v; else delete m[k];
  next.images = Object.keys(m).length ? m : null;
}
function uploadedFiles(c) {
  const out = [c.logo, c.ffBanner].concat(Array.isArray(c.banners) ? c.banners : []);
  if (c.images && typeof c.images === 'object') Object.keys(c.images).forEach(function (k) { out.push(c.images[k]); });
  return out.filter(isUploaded);
}
let renderCache = null;
let cfgVersion = 0;

const SAFE_FILE = /^[a-z0-9._-]+$/i;

function sanitizePackages(list) {
  if (!Array.isArray(list)) throw new Error('প্যাকেজ লিস্ট ঠিক নেই');
  if (list.length < 1) throw new Error('কমপক্ষে ১টি প্যাকেজ রাখতে হবে');
  if (list.length > 40) throw new Error('সর্বোচ্চ ৪০টি প্যাকেজ রাখা যাবে');
  return list.map(function (p, i) {
    const label = String((p && p.label) || '').trim().slice(0, 140);
    let name = String((p && p.name) || '').trim().slice(0, 100);
    const price = Number(p && p.price);
    if (!label) throw new Error('প্যাকেজ ' + (i + 1) + ': নাম/বিবরণ ফাঁকা');
    if (!Number.isFinite(price) || price < 0 || price > 10000000) throw new Error('প্যাকেজ ' + (i + 1) + ': প্রাইস ঠিক নেই');
    if (!name) name = label;
    return { label: label, name: name, price: Math.round(price * 100) / 100 };
  });
}

function sanitizeProd(c) {
  const o = {};
  if (!c || typeof c !== 'object') return o;
  ['name', 'title', 'pill'].forEach(function (k) { if (typeof c[k] === 'string' && c[k].trim()) o[k] = c[k].trim().slice(0, 80); });
  // Package lists are intentionally not stored in admin config. FFX.html is the single source of truth.
  if (Array.isArray(c.rules)) o.rules = c.rules.map(function (x) { return String(x == null ? '' : x).trim().slice(0, 300); }).filter(Boolean).slice(0, 20);
  return o;
}

function sanitizeBanners(list) {
  if (!Array.isArray(list)) throw new Error('ব্যানার লিস্ট ঠিক নেই');
  if (list.length < 1) throw new Error('কমপক্ষে ১টি ব্যানার রাখতে হবে');
  if (list.length > MAX_BANNERS) throw new Error('সর্বোচ্চ ' + MAX_BANNERS + 'টি ব্যানার রাখা যাবে');
  return list.map(function (e) {
    e = String(e);
    if (DEFAULT_BANNERS.indexOf(e) !== -1 || SAFE_FILE.test(e)) return e;
    throw new Error('ব্যানারের নাম ঠিক নেই');
  });
}

function cleanUrl(u) {
  u = String(u == null ? '' : u).trim().slice(0, 300);
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  if (!/^https?:\/\/[^\s<>"']+$/i.test(u)) throw new Error('লিংক ঠিক নেই');
  return u;
}

function sanitizeQuick(list) {
  if (!Array.isArray(list) || list.length !== 3) throw new Error('বাটনের তথ্য ঠিক নেই');
  return list.map(function (q, i) {
    return {
      label: String((q && q.label) || '').trim().slice(0, 30) || DEFAULT_QUICK[i].label,
      url: cleanUrl(q && q.url)
    };
  });
}

function bannerSrc(e) {
  return e.indexOf('default:') === 0 ? '/' + encodeURI(e.slice(8)) : '/uploads/' + e;
}
function bannerList() { return config.banners || DEFAULT_BANNERS; }
function isUploaded(e) { return typeof e === 'string' && e.indexOf('default:') !== 0 && SAFE_FILE.test(e); }

function loadLocal() {
  config = emptyCfg();
  try {
    const j = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (typeof j.logo === 'string' && SAFE_FILE.test(j.logo) && fs.existsSync(path.join(UPLOAD_DIR, j.logo))) config.logo = j.logo;
    if (typeof j.ffBanner === 'string' && SAFE_FILE.test(j.ffBanner) && fs.existsSync(path.join(UPLOAD_DIR, j.ffBanner))) config.ffBanner = j.ffBanner;
    if (j.images && typeof j.images === 'object') {
      const im = {};
      IMG_KEYS.forEach(function (k) {
        const n = j.images[k];
        if (k !== 'logo' && k !== 'ffBanner' && typeof n === 'string' && SAFE_FILE.test(n) && fs.existsSync(path.join(UPLOAD_DIR, n))) im[k] = n;
      });
      if (Object.keys(im).length) config.images = im;
    }
    const pr = {};
    if (j.prod && typeof j.prod === 'object') {
      PRODUCTS.forEach(function (p) {
        if (!j.prod[p.key]) return;
        try { const c = sanitizeProd(j.prod[p.key]); if (Object.keys(c).length) pr[p.key] = c; } catch (e) {}
      });
    }
    if (j.ffPackages) { try { pr.ff = Object.assign({}, pr.ff, { packages: sanitizePackages(j.ffPackages) }); } catch (e) {} }
    if (Object.keys(pr).length) config.prod = pr;
    if (j.texts && typeof j.texts === 'object') {
      const tx = {};
      TEXTS.forEach(function (t) { if (typeof j.texts[t.id] === 'string' && j.texts[t.id].trim()) tx[t.id] = j.texts[t.id].trim().slice(0, t.max); });
      if (Object.keys(tx).length) config.texts = tx;
    }
    if (j.banners) {
      const b = sanitizeBanners(j.banners).filter(function (e) { return !isUploaded(e) || fs.existsSync(path.join(UPLOAD_DIR, e)); });
      config.banners = b.length ? b : null;
    }
    if (j.quick) config.quick = sanitizeQuick(j.quick);
  } catch (e) {}
  cfgVersion++;
  renderCache = null;
}

function writeLocalConfig(obj) {
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

const storage = { mode: USE_GH ? 'github' : 'local', ok: !USE_GH, error: null, repo: GH_REPO, branch: GH_BRANCH };
const shas = {};
let chain = Promise.resolve();
function enqueue(fn) { const run = chain.then(fn); chain = run.catch(function () {}); return run; }

function encPath(p) { return p.split('/').map(encodeURIComponent).join('/'); }
function contentsUrl(p) { return '/repos/' + GH_REPO + '/contents/' + encPath(p); }

async function gh(method, urlPath, body, accept) {
  const headers = {
    'Authorization': 'Bearer ' + GH_TOKEN,
    'Accept': accept || 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'ffx-admin'
  };
  if (body) headers['Content-Type'] = 'application/json';
  try {
    return await fetch(GH_API + urlPath, { method: method, headers: headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw new Error('GitHub এর সাথে যোগাযোগ করা যাচ্ছে না, একটু পরে আবার চেষ্টা করুন');
  }
}

function ghErr(status) {
  if (status === 401) return new Error('GitHub টোকেন (FFX-G) ঠিক নেই বা মেয়াদ শেষ');
  if (status === 403) return new Error('GitHub: অনুমতি নেই বা রেট লিমিট। টোকেনে Contents → Read and write দিন');
  if (status === 404) return new Error('GitHub: repo (' + GH_REPO + ') পাওয়া যায়নি বা টোকেনের এই repo তে অ্যাক্সেস নেই');
  return new Error('GitHub সমস্যা (' + status + ')');
}

async function ensureBranch() {
  const b = await gh('GET', '/repos/' + GH_REPO + '/branches/' + encodeURIComponent(GH_BRANCH));
  if (b.ok) return;
  if (b.status !== 404) throw ghErr(b.status);

  const rp = await gh('GET', '/repos/' + GH_REPO);
  if (!rp.ok) throw ghErr(rp.status);
  const def = (await rp.json()).default_branch;
  const ref = await gh('GET', '/repos/' + GH_REPO + '/git/ref/heads/' + encodeURIComponent(def));
  if (!ref.ok) throw ghErr(ref.status);
  const sha = (await ref.json()).object.sha;
  const mk = await gh('POST', '/repos/' + GH_REPO + '/git/refs', { ref: 'refs/heads/' + GH_BRANCH, sha: sha });
  if (!mk.ok && mk.status !== 422) throw ghErr(mk.status);
}

async function ghPut(p, buf, msg) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const body = { message: msg, content: buf.toString('base64'), branch: GH_BRANCH };
    if (shas[p]) body.sha = shas[p];
    const r = await gh('PUT', contentsUrl(p), body);
    if (r.ok) { shas[p] = (await r.json()).content.sha; return; }
    if (attempt === 0 && (r.status === 409 || r.status === 422)) {
      const g = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH));
      if (g.ok) shas[p] = (await g.json()).sha; else delete shas[p];
      continue;
    }
    throw ghErr(r.status);
  }
  throw new Error('GitHub এ সেভ করা যায়নি, আবার চেষ্টা করুন');
}

async function ghDelete(p, msg) {
  const g = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH));
  if (g.status === 404) return;
  if (!g.ok) throw ghErr(g.status);
  const sha = (await g.json()).sha;
  const r = await gh('DELETE', contentsUrl(p), { message: msg, sha: sha, branch: GH_BRANCH });
  delete shas[p];
  if (!r.ok && r.status !== 404) throw ghErr(r.status);
}

async function ghDownload(p) {
  const r = await gh('GET', contentsUrl(p) + '?ref=' + encodeURIComponent(GH_BRANCH), null, 'application/vnd.github.raw+json');
  if (!r.ok) throw ghErr(r.status);
  return Buffer.from(await r.arrayBuffer());
}

let retryTimer = null;
async function initStorage() {
  loadLocal();
  if (!USE_GH) return;
  if (!GH_REPO) {
    storage.ok = false;
    storage.error = 'repo নাম পাওয়া যায়নি। Render Environment এ FFX-REPO = username/repo দিন';
    return;
  }
  try {
    await ensureBranch();
    const r = await gh('GET', contentsUrl(GH_DIR + '/config.json') + '?ref=' + encodeURIComponent(GH_BRANCH));
    if (r.ok) {
      const j = await r.json();
      shas[GH_DIR + '/config.json'] = j.sha;
      const remote = JSON.parse(Buffer.from(j.content, 'base64').toString('utf8'));
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const remoteFiles = uploadedFiles(remote);
      for (const n of remoteFiles) {
        if (typeof n === 'string' && SAFE_FILE.test(n) && !fs.existsSync(path.join(UPLOAD_DIR, n))) {
          fs.writeFileSync(path.join(UPLOAD_DIR, n), await ghDownload(GH_DIR + '/uploads/' + n));
        }
      }
      writeLocalConfig(remote);
      loadLocal();
    } else if (r.status === 404) {

      if (Object.keys(config).some(function (k) { return config[k]; })) {
        await enqueue(async function () {
          const localFiles = uploadedFiles(config);
          for (const n of localFiles) {
            await ghPut(GH_DIR + '/uploads/' + n, fs.readFileSync(path.join(UPLOAD_DIR, n)), 'Initial sync');
          }
          await ghPut(GH_DIR + '/config.json', Buffer.from(JSON.stringify(config, null, 2)), 'Initial sync');
        });
      }
    } else {
      throw ghErr(r.status);
    }
    storage.ok = true;
    storage.error = null;
  } catch (e) {
    storage.ok = false;
    storage.error = e.message || 'GitHub সংযোগ হয়নি';
    console.log('GitHub init error:', storage.error);
    if (!retryTimer) {
      retryTimer = setTimeout(function () { retryTimer = null; ready = initStorage(); }, 30000);
      retryTimer.unref();
    }
  }
}

async function commit(next, msg, add, del) {
  if (USE_GH && !storage.ok) throw new Error('GitHub এর সাথে এখনো সংযোগ হয়নি। উপরের "আবার চেষ্টা করুন" চাপুন।');
  if (USE_GH) {
    await enqueue(async function () {
      const done = [];
      try {
        for (const f of add) { await ghPut(GH_DIR + '/uploads/' + f.name, f.buf, msg); done.push(f.name); }
        await ghPut(GH_DIR + '/config.json', Buffer.from(JSON.stringify(next, null, 2)), msg);
      } catch (e) {
        for (const n of done) { try { await ghDelete(GH_DIR + '/uploads/' + n, 'Rollback'); } catch (_) {} }
        throw e;
      }
    });
  }
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  add.forEach(function (f) { fs.writeFileSync(path.join(UPLOAD_DIR, f.name), f.buf); });
  writeLocalConfig(next);
  config = next;
  cfgVersion++;
  renderCache = null;
  del.forEach(function (n) {
    removeUpload(n);
    if (USE_GH) enqueue(function () { return ghDelete(GH_DIR + '/uploads/' + n, 'Remove old image'); }).catch(function () {});
  });
}

let ready = initStorage();

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function packagesHtml(list) {
  return list.map(function (p) {
    return '        <button type="button" class="pk" data-name="' + esc(p.name) + '" data-price="' + esc(p.price) +
      '"><span>' + esc(p.label) + '</span><b>BDT ' + esc(p.price) + '</b></button>';
  }).join('\n');
}

function unesc(s) { return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'); }
function stripTags(s) { return String(s).replace(/<[^>]+>/g, ''); }
function jsStr(s) { return JSON.stringify(String(s)).replace(/</g, '\\u003c'); }
function parseDefaults(html) {
  const out = {};
  PRODUCTS.forEach(function (p) {
    const d = { name: '', title: '', pill: '', packages: [], rules: [] };
    const cm = html.match(new RegExp('data-open="' + p.hash + '"[^>]*>[\\s\\S]*?<p>([\\s\\S]*?)</p>'));
    if (cm) d.name = unesc(stripTags(cm[1])).trim();
    const s = html.indexOf('<main class="wrap" id="' + p.view + '"');
    const e = s < 0 ? -1 : html.indexOf('</main>', s);
    if (s >= 0 && e > s) {
      const seg = html.slice(s, e);
      let m = seg.match(/<h1>([\s\S]*?)<\/h1>/); if (m) d.title = unesc(stripTags(m[1])).trim();
      m = seg.match(/<span class="pv-pill">(?:<svg[\s\S]*?<\/svg>)?([\s\S]*?)<\/span>/); if (m) d.pill = unesc(m[1]).trim();
      const gm = p.grid && seg.match(new RegExp('<div class="pk-grid" id="' + p.grid + '">([\\s\\S]*?)</div>'));
      if (gm) {
        const re = /<button[^>]*class="pk"[^>]*data-name="([^"]*)"[^>]*data-price="([^"]*)"[^>]*>\s*<span>([\s\S]*?)<\/span>/g; let b;
        while ((b = re.exec(gm[1]))) d.packages.push({ label: unesc(b[3]).trim(), name: unesc(b[1]), price: Number(b[2]) });
      }
      const rm = seg.match(/<ul class="rl">([\s\S]*?)<\/ul>/);
      if (rm) { const re = /<li>([\s\S]*?)<\/li>/g; let b; while ((b = re.exec(rm[1]))) d.rules.push(unesc(stripTags(b[1])).trim()); }
    }
    out[p.key] = d;
  });
  return out;
}
let defCache = { mtime: 0, v: null };
function getDefaults() {
  try {
    const f = path.join(ROOT_DIR, 'FFX.html');
    const st = fs.statSync(f);
    if (!defCache.v || defCache.mtime !== st.mtimeMs) defCache = { mtime: st.mtimeMs, v: parseDefaults(fs.readFileSync(f, 'utf8')) };
    return defCache.v;
  } catch (e) { return {}; }
}

function applyProducts(html) {
  const P = config.prod || {};
  PRODUCTS.forEach(function (p) {
    const c = P[p.key];
    if (!c) return;
    if (c.name) html = html.replace(new RegExp('(data-open="' + p.hash + '"[^>]*>[\\s\\S]*?<p>)[\\s\\S]*?(</p>)'), function (m, a, b) { return a + esc(c.name) + b; });
    const s = html.indexOf('<main class="wrap" id="' + p.view + '"');
    const e = s < 0 ? -1 : html.indexOf('</main>', s);
    if (s < 0 || e < 0) return;
    let seg = html.slice(s, e);
    if (c.title) seg = seg.replace(/(<h1>)[\s\S]*?(<\/h1>)/, function (m, a, b) { return a + esc(c.title) + b; });
    if (c.pill) seg = seg.replace(/(<span class="pv-pill">(?:<svg[\s\S]*?<\/svg>)?)[\s\S]*?(<\/span>)/, function (m, a, b) { return a + esc(c.pill) + b; });
    if (c.rules) seg = seg.replace(/(<ul class="rl">)[\s\S]*?(<\/ul>)/, function (m, a, b) { return a + '\n' + c.rules.map(function (r) { return '        <li>' + esc(r) + '</li>'; }).join('\n') + '\n      ' + b; });
    html = html.slice(0, s) + seg + html.slice(e);
  });
  return html;
}

function applyTexts(html, inj) {
  const T = config.texts || {};
  if (T.siteName) {
    const v = esc(T.siteName);
    html = html.split('<title>Nickname</title>').join('<title>' + v + '</title>')
      .split('data-site-name>Nickname<').join('data-site-name>' + v + '<')
      .split('alt="Nickname"').join('alt="' + v + '"')
      .split("(typeof website_name !== 'undefined'").join("(window.__SITE ? window.__SITE : typeof website_name !== 'undefined'");
    inj.push('window.__SITE = ' + jsStr(T.siteName) + ';');
  }
  if (T.pop) {
    html = html.split("(typeof notification_text !== 'undefined'").join("(window.__POP ? window.__POP : typeof notification_text !== 'undefined'");
    inj.push('window.__POP = ' + jsStr(T.pop) + ';');
    html = html.replace(/(<p id="popText">)[\s\S]*?(<\/p>)/, function (m, a, b) { return a + esc(T.pop).split(/\r?\n/).join('<br>') + b; });
  }
  TEXTS.forEach(function (t) {
    if (!T[t.id] || t.id === 'siteName' || t.id === 'pop' || t.id === 'playUrl') return;
    const w = t.wrap || ['>', '<'];
    html = html.split(w[0] + t.def + w[1]).join(w[0] + esc(T[t.id]) + w[1]);
  });
  if (T.hours) html = html.split(TEXTS.filter(function (t) { return t.id === 'hours'; })[0].def).join(esc(T.hours));
  if (T.playUrl) html = html.replace('<a class="play" href="#">', '<a class="play" href="' + esc(T.playUrl) + '" target="_blank" rel="noopener noreferrer">');
  return html;
}

function applySiteConfig(html) {
  const inj = [];

  if (config.banners) {
    const slides = config.banners.map(function (e, i) {
      return '      <div class="slide"><img src="' + esc(bannerSrc(e)) + '" alt="Banner ' + (i + 1) + '" draggable="false" decoding="async"></div>';
    }).join('\n');
    const dots = config.banners.map(function (e, i) { return '<i' + (i === 0 ? ' class="on"' : '') + '></i>'; }).join('');
    html = html.replace(/(<div class="track" id="track">)[\s\S]*?(<\/div>\s*<div class="dots" id="dots">)[\s\S]*?(<\/div>)/, function (m, a, b, c) {
      return a + '\n' + slides + '\n    ' + b + dots + c;
    });
  }

  if (config.quick) {
    const icons = ['tg', 'grp', 'yt'], keys = ['telegram-channel', 'telegram-group', 'youtube-channel'], small = ['Support', 'Group', 'Channel'];
    const items = config.quick.map(function (x, i) {
      return '    <a class="q" href="#" data-link="' + keys[i] + '"><span class="ic"><svg class="f"><use href="#' + icons[i] + '"/></svg></span><span><small>' + small[i] + '</small><b>' + esc(x.label) + '</b></span></a>';
    }).join('\n');
    html = html.replace(/(<div class="quick">)[\s\S]*?(<\/div>)/, function (m, a, b) { return a + '\n' + items + '\n  ' + b; });
    const L = { tgCh: config.quick[0].url, tgGrp: config.quick[1].url, yt: config.quick[2].url };
    if (L.tgCh || L.tgGrp || L.yt) {
      inj.push('window.__LINKS = ' + JSON.stringify(L).replace(/</g, '\\u003c') + ';');
      html = html.split("bindLinks('[data-link=\"telegram-channel\"]', validTgCh);").join("bindLinks('[data-link=\"telegram-channel\"]', (window.__LINKS && window.__LINKS.tgCh) || validTgCh);");
      html = html.split("bindLinks('[data-link=\"telegram-group\"]', validTgGrp);").join("bindLinks('[data-link=\"telegram-group\"]', (window.__LINKS && window.__LINKS.tgGrp) || validTgGrp);");
      html = html.split("bindLinks('[data-link=\"youtube-channel\"]', validYtCh);").join("bindLinks('[data-link=\"youtube-channel\"]', (window.__LINKS && window.__LINKS.yt) || validYtCh);");
    }
  }
  html = applyProducts(html);
  html = applyTexts(html, inj);
  if (inj.length) html = html.replace('window.ACCOUNT_CONFIG = window.ACCOUNT_CONFIG || {};', function (m) { return m + '\n' + inj.join('\n'); });
  return html;
}

function getHomePage(cb) {
  const file = path.join(ROOT_DIR, 'FFX.html');
  fs.stat(file, function (err, st) {
    if (err || !st.isFile()) return cb(null);
    if (renderCache && renderCache.mtime === st.mtimeMs && renderCache.cfgVersion === cfgVersion) return cb(renderCache);
    fs.readFile(file, 'utf8', function (e2, html) {
      if (e2) return cb(null);
      IMG_KEYS.forEach(function (k) {
        const f = imgGet(config, k);
        if (f) html = html.split(IMAGES[k].file).join('/uploads/' + f);
      });
      html = applySiteConfig(html);
      const raw = Buffer.from(html, 'utf8');
      zlib.gzip(raw, function (e3, gz) {
        renderCache = { mtime: st.mtimeMs, cfgVersion: cfgVersion, raw: raw, gz: e3 ? null : gz };
        cb(renderCache);
      });
    });
  });
}

function sendHome(req, res) {
  getHomePage(function (page) {
    if (!page) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const headers = {
      'Content-Type': MIME_TYPES['.html'],
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Vary': 'Accept-Encoding'
    };
    const wantsGzip = page.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    if (wantsGzip) headers['Content-Encoding'] = 'gzip';
    res.writeHead(200, headers);
    res.end(wantsGzip ? page.gz : page.raw);
  });
}

const SECRET = crypto.createHash('sha256').update('ffx-admin-secret:' + ADMIN_PASSWORD).digest();

function safeEq(a, b) {
  const A = crypto.createHash('sha256').update(String(a)).digest();
  const B = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(A, B);
}
function sign(exp) { return crypto.createHmac('sha256', SECRET).update(String(exp)).digest('hex'); }
function makeToken() { const exp = Date.now() + SESSION_MS; return { token: exp + '.' + sign(exp), expires: exp }; }
function checkToken(t) {
  if (!ADMIN_PASSWORD || typeof t !== 'string') return false;
  const parts = t.split('.');
  if (parts.length !== 2 || !/^\d+$/.test(parts[0])) return false;
  if (Number(parts[0]) < Date.now()) return false;
  return safeEq(parts[1], sign(parts[0]));
}
function isAuthed(req) {
  const h = req.headers['authorization'] || '';
  return checkToken(h.startsWith('Bearer ') ? h.slice(7).trim() : '');
}

const LOCK_MS = 15 * 60 * 1000;
const fails = new Map();
let globalFails = { n: 0, first: Date.now() };
function clientIp(req) {
  return ((req.headers['x-forwarded-for'] || '').split(',')[0].trim()) || req.socket.remoteAddress || 'unknown';
}
function lockedFor(ip) {
  const now = Date.now();
  if (now - globalFails.first > LOCK_MS) globalFails = { n: 0, first: now };
  if (globalFails.n >= 40) return LOCK_MS - (now - globalFails.first);
  const f = fails.get(ip);
  if (!f) return 0;
  if (now - f.first > LOCK_MS) { fails.delete(ip); return 0; }
  return f.n >= 5 ? LOCK_MS - (now - f.first) : 0;
}
function recordFail(ip) {
  const f = fails.get(ip);
  if (!f || Date.now() - f.first > LOCK_MS) fails.set(ip, { n: 1, first: Date.now() });
  else f.n++;
  globalFails.n++;
}
setInterval(function () {
  const now = Date.now();
  fails.forEach(function (v, k) { if (now - v.first > LOCK_MS) fails.delete(k); });
}, 5 * 60 * 1000).unref();

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise(function (resolve, reject) {
    let size = 0; const chunks = [];
    req.on('data', function (c) {
      size += c.length;
      if (size > limit) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', function () { resolve(Buffer.concat(chunks).toString('utf8')); });
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const txt = await readBody(req, limit || 64 * 1024);
  try { return JSON.parse(txt || '{}'); } catch (e) { throw new Error('bad_json'); }
}

function currentView() {
  const defs = getDefaults();
  const images = {};
  IMG_KEYS.forEach(function (k) {
    const f = imgGet(config, k);
    images[k] = { src: f ? '/uploads/' + f : null, def: '/' + IMAGES[k].file, custom: !!f };
  });
  const P = config.prod || {}, T = config.texts || {};
  return {
    images: images,
    products: PRODUCTS.map(function (p) {
      const c = P[p.key] || {}, d = defs[p.key] || { name: '', title: '', pill: '', packages: [], rules: [] };
      return {
        key: p.key, img: p.img, hasGrid: !!p.grid, hasRules: d.rules.length > 0 || !!c.rules,
        name: c.name || d.name, title: c.title || d.title, pill: c.pill || d.pill,
        packages: d.packages, rules: c.rules || d.rules,
        defaults: d, anyCustom: Object.keys(c).length > 0,
        custom: { packages: false, rules: !!c.rules }
      };
    }),
    texts: TEXTS.map(function (t) {
      return { id: t.id, label: t.label, def: t.def, value: T[t.id] || t.def, custom: !!T[t.id], multi: !!t.multi, url: !!t.url, max: t.max };
    }),
    banners: bannerList().map(function (e) { return { id: e, src: bannerSrc(e), isDefault: !isUploaded(e) }; }),
    bannersCustom: !!config.banners,
    quick: config.quick || DEFAULT_QUICK,
    quickCustom: !!config.quick,
    maxBanners: MAX_BANNERS,
    storage: { mode: storage.mode, ok: storage.ok, error: storage.error, repo: storage.repo, branch: storage.branch },
    persistent: !!(process.env.FIREBASE_SERVICE_ACCOUNT_FILE || process.env.FIREBASE_SERVICE_ACCOUNT_JSON)
  };
}

function detectImage(buf) {
  if (buf.length > 12 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

function removeUpload(name) {
  if (name && SAFE_FILE.test(name)) fs.unlink(path.join(UPLOAD_DIR, name), function () {});
}


async function loadWalletLedger() {
  const db = getWalletFirestore();
  const ref = db.collection('walletData').doc('ledger');
  const snap = await ref.get();
  if (snap.exists) return normalizeWalletLedger(snap.data());

  // One-time import if a previous local wallet-ledger.json is available.
  let initial = { deposits: [], orders: [] };
  const legacyPaths = [
    WALLET_FILE,
    path.join(ROOT_DIR, 'data', 'wallet-ledger.json'),
    process.env.DATA_DIR ? path.join(path.resolve(process.env.DATA_DIR), 'wallet-ledger.json') : ''
  ].filter(Boolean);
  for (const legacyPath of legacyPaths) {
    try {
      const old = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
      initial = normalizeWalletLedger(old);
      if (initial.deposits.length || initial.orders.length) {
        console.log('Wallet ledger migration source found:', legacyPath);
        break;
      }
    } catch (_) {}
  }

  return db.runTransaction(async function (tx) {
    const current = await tx.get(ref);
    if (current.exists) return normalizeWalletLedger(current.data());
    tx.create(ref, Object.assign({}, initial, { migratedAt: Date.now() }));
    return initial;
  });
}
async function saveWalletLedger(ledger) {
  const db = getWalletFirestore();
  const safe = normalizeWalletLedger(ledger);
  await db.collection('walletData').doc('ledger').set(
    Object.assign({}, safe, { updatedAt: Date.now() }),
    { merge: false }
  );
}

// Send an order notification to the admin's private Telegram chat.
// The bot token is read only from Render environment variables and is never exposed to the browser.
function telegramHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>\"]/g, function (ch) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' })[ch];
  });
}
async function sendTelegramOrderNotice(order) {
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) return false;
  const method = order.paymentMethod ? String(order.paymentMethod).toUpperCase() : 'Wallet';
  const lines = [
    '🔔 <b>SIAM TOP UP — অর্ডার Processing</b>',
    '<b>Order ID:</b> ' + telegramHtml(order.id),
    '<b>Player ID:</b> ' + telegramHtml(order.gameUid),
    '<b>Package:</b> ' + telegramHtml(order.product),
    '<b>Price:</b> ৳' + telegramHtml(order.price),
    '<b>Payment:</b> ' + telegramHtml(method),
    '<b>Transaction ID:</b> ' + telegramHtml(order.trx || 'N/A'),
    '<b>Customer:</b> ' + telegramHtml(order.name || order.email || order.uid || 'N/A')
  ];
  try {
    const response = await fetch('https://api.telegram.org/bot' + encodeURIComponent(botToken) + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: lines.join('\n'), parse_mode: 'HTML', disable_web_page_preview: true })
    });
    if (!response.ok) return false;
    const result = await response.json();
    return !!(result && result.ok);
  } catch (_) {
    return false;
  }
}
async function getFirebaseCerts() {
  if (firebaseCerts && Date.now() < firebaseCertExpiry) return firebaseCerts;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('Firebase token যাচাই করা যাচ্ছে না');
  firebaseCerts = await r.json();
  const cc = r.headers.get('cache-control') || '';
  const m = /max-age=(\d+)/i.exec(cc);
  firebaseCertExpiry = Date.now() + Math.max(300, m ? Number(m[1]) : 3600) * 1000;
  return firebaseCerts;
}
async function verifyFirebaseUser(req) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('লগইন করুন');
  let head, payload;
  try { head = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); }
  catch (_) { throw new Error('লগইন টোকেন সঠিক নয়'); }
  if (head.alg !== 'RS256' || !head.kid) throw new Error('লগইন টোকেন সঠিক নয়');
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID || payload.iss !== 'https://securetoken.google.com/' + FIREBASE_PROJECT_ID || !payload.sub || payload.sub !== payload.user_id || payload.exp <= now || payload.iat > now + 60 || payload.auth_time > now + 60) throw new Error('লগইন সেশন শেষ হয়েছে');
  const certs = await getFirebaseCerts();
  const cert = certs[head.kid];
  if (!cert) { firebaseCertExpiry = 0; throw new Error('লগইন টোকেন যাচাই ব্যর্থ'); }
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), cert, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('লগইন টোকেন যাচাই ব্যর্থ');
  return { uid: payload.sub, email: String(payload.email || '').slice(0, 180), name: String(payload.name || '').slice(0, 100) };
}
// MYSAIT production integration. The secret is read only from the Render environment.
const MYSAIT_API_KEY = String(process.env.MYSAIT_API_KEY || '').trim();
const MYSAIT_BASE_URL = 'https://mysait.shop';
function getMysaitPackage(productKey, productName) {
  const name = String(productName || '').trim().toLowerCase();
  const numeric = name.match(/^(\d+)\s*diamond(?:s)?$/i);
  if (productKey === 'uid') {
    if (name === 'weekly') return { code: 'shell', package: 'weekly', qty: 1 };
    if (name === 'monthly') return { code: 'shell', package: 'monthly', qty: 1 };
    if (numeric && ['115','240','610','1240','2530'].includes(numeric[1])) return { code: 'shell', package: numeric[1], qty: 1 };
  }
  if (productKey === 'wm') {
    const m = name.match(/^(\d+)x\s*weekly$/i);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 5) return { code: 'shell', package: 'weekly', qty: Number(m[1]) };
    const mo = name.match(/^(\d+)x\s*monthly$/i);
    if (mo && Number(mo[1]) >= 1 && Number(mo[1]) <= 3) return { code: 'shell', package: 'monthly', qty: Number(mo[1]) };
    if (name === 'weekly') return { code: 'shell', package: 'weekly', qty: 1 };
    if (name === 'monthly') return { code: 'shell', package: 'monthly', qty: 1 };
  }
  if (productKey === 'wl') {
    const m = name.match(/^(\d+)x\s*weekly lite$/i);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 5) return { code: 'shell', package: 'lite', qty: Number(m[1]) };
  }
  if (productKey === 'lu' && name === 'full level up (1270 diamond)') return { code: 'shell', package: 'fulllevelup', qty: 1 };
  if (productKey === 'in') {
    if (name === 'weekly (indo)') return { code: 'indoshell', package: 'weekly', qty: 1 };
    if (name === 'monthly (indo)') return { code: 'indoshell', package: 'monthly', qty: 1 };
    const im = name.match(/^(50|70|140|355|720)\s*diamond\s*\(indo\)$/i);
    if (im) return { code: 'indoshell', package: im[1], qty: 1 };
  }
  return null;
}
async function submitMysaitTopup(order) {
  if (!MYSAIT_API_KEY) throw new Error('Render Environment-এ MYSAIT_API_KEY সেট করা নেই');
  const pkg = getMysaitPackage(order.productKey, order.product);
  if (!pkg) throw new Error('এই প্যাকেজের MYSAIT Package Code এখনো ম্যাপ করা হয়নি। টাকা কাটা হয়নি।');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(MYSAIT_BASE_URL + '/topup', {
      method: 'POST',
      headers: { 'api-key': MYSAIT_API_KEY, 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ orderid: order.id, playerid: order.gameUid, code: pkg.code, package: pkg.package, qty: pkg.qty }),
      signal: controller.signal
    });
    const raw = await response.text();
    let data; try { data = JSON.parse(raw); } catch (_) { data = { message: raw.slice(0, 300) }; }
    if (!response.ok || data.success === false || data.status === 'failed' || data.status === 'error') {
      const message = data.message || data.error || data.detail || ('MYSAIT HTTP ' + response.status);
      throw new Error(String(message).slice(0, 240));
    }
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('MYSAIT API response timeout; অর্ডারের অবস্থা Dashboard-এ যাচাই করুন।');
    throw e;
  } finally { clearTimeout(timeout); }
}

function walletBalance(ledger, uid) {
  const added = ledger.deposits.filter(x => x.uid === uid && x.status === 'approved').reduce((n, x) => n + Number(x.amount), 0);
  const spent = (ledger.orders || []).filter(x => x.uid === uid && x.paymentType !== 'manual' && ['pending','processing','completed'].includes(x.status)).reduce((n, x) => n + Number(x.price), 0);
  return Math.max(0, Math.round((added - spent) * 100) / 100);
}
async function walletApi(req, res, pathname) {
  // Simulation-only Shop2Topup test endpoints. These never contact the provider.
  if (pathname === '/api/wallet/shop2topup-test/catalog' && req.method === 'GET') {
    return sendJson(res, 200, shop2topupTest.simulatedCatalog());
  }
  if (pathname === '/api/wallet/shop2topup-test/validate' && req.method === 'POST') {
    const body = await readJson(req, 4096);
    return sendJson(res, 200, shop2topupTest.simulatedPlayerValidation(body.playerId));
  }
  if (pathname === '/api/wallet/shop2topup-test/order' && req.method === 'POST') {
    const body = await readJson(req, 4096);
    try {
      const result = shop2topupTest.simulatedOrder(body);
      shop2topupSimOrders.set(result.order.order_id, result.order);
      return sendJson(res, 201, result);
    } catch (e) { return sendJson(res, 400, { success: false, error: e.message }); }
  }
  const testStatus = /^\/api\/wallet\/shop2topup-test\/orders\/([a-f0-9-]+)$/.exec(pathname);
  if (req.method === 'GET' && testStatus) {
    const order = shop2topupSimOrders.get(testStatus[1]);
    return order ? sendJson(res, 200, { success: true, order }) : sendJson(res, 404, { success: false, error: 'Test order not found' });
  }
  let user;
  try { user = await verifyFirebaseUser(req); }
  catch (e) { return sendJson(res, 401, { error: e.message || 'লগইন করুন' }); }
  const ledger = await loadWalletLedger();
  if (req.method === 'GET' && pathname === '/api/wallet/me') {
    const mine = ledger.deposits.filter(x => x.uid === user.uid).sort((a,b) => b.createdAt - a.createdAt);
    const myOrders = (ledger.orders || []).filter(x => x.uid === user.uid).sort((a,b) => b.createdAt - a.createdAt);
    return sendJson(res, 200, {
      balance: walletBalance(ledger, user.uid),
      deposits: mine.map(({id, amount, method, trx, status, createdAt, reviewedAt, note}) => ({id, amount, method, trx, status, createdAt, reviewedAt, note})),
      orders: myOrders.map(x => ({ id:x.id, status:x.status, date:x.createdAt, updated:x.updatedAt, package:x.product, price:x.price, playerId:x.gameUid, productKey:x.productKey, paymentMethod:x.paymentMethod || '', trx:x.trx || '' }))
    });
  }
  if (req.method === 'POST' && pathname === '/api/wallet/manual-order') {
    const body = await readJson(req, 8192);
    const product = String(body.product || '').trim().slice(0, 100);
    const productKey = String(body.productKey || 'uid').trim();
    const gameUid = String(body.gameUid || '').trim();
    const price = Math.round(Number(body.price) * 100) / 100;
    const paymentMethod = String(body.paymentMethod || '').toLowerCase();
    const trx = String(body.trx || '').trim().toUpperCase().replace(/\s+/g, '');
    const productDef = PRODUCTS.find(x => x.key === productKey && x.key !== 'uc');
    if (!productDef) return sendJson(res, 400, { error: 'প্রোডাক্ট নির্বাচন সঠিক নয়' });
    const defaults = getDefaults();
    const packageList = (defaults[productKey] && defaults[productKey].packages) || [];
    const matched = packageList.find(x => x.name === product || x.label === product);
    if (!matched || Number(matched.price) !== price || !Number.isFinite(price) || price <= 0) return sendJson(res, 400, { error: 'প্যাকেজ/মূল্য সঠিক নয়। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।' });
    if (!/^\d{6,24}$/.test(gameUid)) return sendJson(res, 400, { error: 'সঠিক Free Fire UID দিন' });
    if (!['bkash', 'nagad', 'rocket'].includes(paymentMethod)) return sendJson(res, 400, { error: 'বিকাশ, নগদ অথবা রকেট নির্বাচন করুন' });
    if (!/^[A-Z0-9-]{6,30}$/.test(trx)) return sendJson(res, 400, { error: 'সঠিক Transaction ID দিন' });
    ledger.orders = ledger.orders || [];
    const duplicateDeposit = ledger.deposits.some(x => String(x.trx || '').trim().toUpperCase().replace(/\s+/g, '') === trx);
    const duplicateOrder = ledger.orders.some(x => String(x.trx || '').trim().toUpperCase().replace(/\s+/g, '') === trx);
    if (duplicateDeposit || duplicateOrder) return sendJson(res, 409, { error: 'এই Transaction ID আগে ব্যবহার করা হয়েছে' });
    const rec = { id: crypto.randomBytes(12).toString('hex'), uid: user.uid, email: user.email, name: user.name, gameUid, productKey, product: matched.name || product, price, paymentType: 'manual', paymentMethod, trx, status: 'pending', createdAt: Date.now(), updatedAt: Date.now(), note: 'পেমেন্ট Transaction ID অ্যাডমিন যাচাই অপেক্ষমাণ' };
    ledger.orders.push(rec); await saveWalletLedger(ledger);
    return sendJson(res, 201, { ok: true, message: 'অর্ডার আবেদন জমা হয়েছে। Transaction ID যাচাই শেষে অ্যাডমিন অর্ডার Processing করবে।', order: rec });
  }
  if (req.method === 'POST' && pathname === '/api/wallet/order') {
    const body = await readJson(req, 8192);
    const product = String(body.product || '').trim().slice(0, 100);
    const productKey = String(body.productKey || 'uid').trim();
    const uid = String(body.gameUid || '').trim();
    const price = Math.round(Number(body.price) * 100) / 100;
    const productDef = PRODUCTS.find(x => x.key === productKey && x.key !== 'uc');
    if (!productDef) return sendJson(res, 400, { error: 'প্রোডাক্ট নির্বাচন সঠিক নয়' });
    const defaults = getDefaults();
    // Validate orders against the exact package list parsed from FFX.html.
    const packageList = (defaults[productKey] && defaults[productKey].packages) || [];
    const matched = packageList.find(x => x.name === product || x.label === product);
    if (!matched || Number(matched.price) !== price || !Number.isFinite(price) || price <= 0) return sendJson(res, 400, { error: 'প্যাকেজ/মূল্য সঠিক নয়। পেজ রিফ্রেশ করে আবার চেষ্টা করুন।' });
    if (!/^\d{6,24}$/.test(uid)) return sendJson(res, 400, { error: 'সঠিক Free Fire UID দিন' });
    if (walletBalance(ledger, user.uid) < price) return sendJson(res, 400, { error: 'আপনার Wallet-এ পর্যাপ্ত টাকা নেই' });
    const rec = { id: crypto.randomBytes(12).toString('hex'), uid: user.uid, email: user.email, name: user.name, gameUid: uid, productKey, product: matched.name || product, price, status: 'pending', createdAt: Date.now(), updatedAt: Date.now(), note: 'MYSAIT-এ অর্ডার পাঠানো হচ্ছে' };
    let providerResult;
    try { providerResult = await submitMysaitTopup(rec); }
    catch (e) { return sendJson(res, 502, { error: 'MYSAIT অর্ডার গ্রহণ করেনি: ' + e.message, charged: false }); }
    rec.provider = 'MYSAIT';
    rec.providerOrderId = String(providerResult.orderid || rec.id);
    rec.providerStatus = String(providerResult.status || (providerResult.success ? 'processing' : 'unknown'));
    rec.status = ['success','completed'].includes(rec.providerStatus.toLowerCase()) ? 'completed' : 'processing';
    rec.note = rec.status === 'completed' ? 'MYSAIT ডেলিভারি সম্পন্ন দেখিয়েছে' : 'MYSAIT অর্ডার গ্রহণ করেছে; ডেলিভারি চলছে';
    rec.providerResponse = { status: rec.providerStatus, nickname: providerResult.nickname || providerResult.player_nickname || '', diamondsSent: providerResult.diamonds_sent || providerResult.sent || '' };
    ledger.orders = ledger.orders || [];
    ledger.orders.push(rec); await saveWalletLedger(ledger);
    return sendJson(res, 201, { ok: true, message: rec.note, order: rec, balance: walletBalance(ledger, user.uid) });
  }
  if (req.method === 'POST' && pathname === '/api/wallet/deposit') {
    const body = await readJson(req, 8192);
    const amount = Math.round(Number(body.amount) * 100) / 100;
    const method = String(body.method || '').toLowerCase();
    const trx = String(body.trx || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!Number.isFinite(amount) || amount < 10 || amount > 50000) return sendJson(res, 400, { error: '১০ থেকে ৫০,০০০ টাকার মধ্যে পরিমাণ দিন' });
    if (!['bkash','nagad','rocket'].includes(method)) return sendJson(res, 400, { error: 'পেমেন্ট মাধ্যম নির্বাচন করুন' });
    if (!/^[A-Z0-9-]{6,30}$/.test(trx)) return sendJson(res, 400, { error: 'সঠিক Transaction ID দিন' });
    if (ledger.deposits.some(x => String(x.trx || '').trim().toUpperCase().replace(/\s+/g, '') === trx)) return sendJson(res, 409, { error: 'এই Transaction ID আগে জমা দেওয়া হয়েছে' });
    const rec = { id: crypto.randomBytes(12).toString('hex'), uid: user.uid, email: user.email, name: user.name, amount, method, trx, status: 'pending', createdAt: Date.now(), reviewedAt: null, note: '' };
    ledger.deposits.push(rec);
    await saveWalletLedger(ledger);
    return sendJson(res, 201, { ok: true, message: 'আবেদন জমা হয়েছে। অ্যাডমিন যাচাই করার পর ব্যালেন্স যোগ হবে।', deposit: { id: rec.id, amount, method, trx, status: rec.status, createdAt: rec.createdAt } });
  }
  return sendJson(res, 404, { error: 'Not found' });
}

async function handleApi(req, res, pathname) {
  try {
    // Public, privacy-safe recent top-up feed for the home page.
    // Never expose email, Firebase UID, game UID, transaction ID or payment details.
    if (req.method === 'GET' && pathname === '/api/public/recent-orders') {
      const ledger = await loadWalletLedger();
      const orders = (ledger.orders || [])
        .filter(x => x && x.status !== 'rejected')
        .slice()
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .slice(0, 20)
        .map(x => ({
          name: String(x.name || 'একজন গ্রাহক').trim().slice(0, 60) || 'একজন গ্রাহক',
          package: String(x.product || 'টপ আপ').slice(0, 100),
          price: Number(x.price) || 0,
          createdAt: Number(x.createdAt) || 0,
          status: String(x.status || 'pending')
        }));
      return sendJson(res, 200, { orders });
    }
    if (pathname.startsWith('/api/wallet/')) return await walletApi(req, res, pathname);
    if (pathname.startsWith('/api/admin/orders')) {
      if (!isAuthed(req)) return sendJson(res, 401, { error: 'অ্যাডমিন লগইন করুন' });
      const ledger = await loadWalletLedger(); ledger.orders = ledger.orders || [];
      if (req.method === 'GET' && pathname === '/api/admin/orders') return sendJson(res, 200, { orders: ledger.orders.slice().sort((a,b) => b.createdAt-a.createdAt) });
      const m = /^\/api\/admin\/orders\/([a-f0-9]+)\/(processing|completed|rejected)$/.exec(pathname);
      if (req.method === 'POST' && m) {
        const item = ledger.orders.find(x => x.id === m[1]);
        if (!item) return sendJson(res, 404, { error: 'অর্ডার পাওয়া যায়নি' });
        if (item.status === 'rejected' || item.status === 'completed') return sendJson(res, 409, { error: 'এই অর্ডার আগেই নিষ্পত্তি হয়েছে' });
        const body = await readJson(req, 4096);
        item.status = m[2]; item.updatedAt = Date.now(); item.note = String(body.note || '').trim().slice(0,200);
        await saveWalletLedger(ledger);
        let telegramNotified = !!item.telegramNotifiedAt;
        if (m[2] === 'processing' && !telegramNotified) {
          telegramNotified = await sendTelegramOrderNotice(item);
          if (telegramNotified) {
            item.telegramNotifiedAt = Date.now();
            await saveWalletLedger(ledger);
          }
        }
        return sendJson(res, 200, { ok: true, order: item, balance: walletBalance(ledger, item.uid), telegramNotified });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (pathname.startsWith('/api/admin/deposits')) {
      if (!isAuthed(req)) return sendJson(res, 401, { error: 'অ্যাডমিন লগইন করুন' });
      const ledger = await loadWalletLedger();
      if (req.method === 'GET' && pathname === '/api/admin/deposits') return sendJson(res, 200, { deposits: ledger.deposits.slice().sort((a,b) => b.createdAt-a.createdAt) });
      const m = /^\/api\/admin\/deposits\/([a-f0-9]+)\/(approve|reject)$/.exec(pathname);
      if (req.method === 'POST' && m) {
        const item = ledger.deposits.find(x => x.id === m[1]);
        if (!item) return sendJson(res, 404, { error: 'আবেদন পাওয়া যায়নি' });
        if (item.status !== 'pending') return sendJson(res, 409, { error: 'এই আবেদন আগেই নিষ্পত্তি হয়েছে' });
        const body = await readJson(req, 4096);
        item.status = m[2] === 'approve' ? 'approved' : 'rejected';
        item.reviewedAt = Date.now(); item.note = String(body.note || '').trim().slice(0, 200);
        await saveWalletLedger(ledger);
        return sendJson(res, 200, { ok: true, deposit: item, balance: walletBalance(ledger, item.uid) });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (req.method === 'POST' && pathname === '/api/admin/login') {
      if (!ADMIN_PASSWORD) return sendJson(res, 503, { error: 'Render এ FFX-PASS সেট করা নেই। Environment এ FFX-PASS যোগ করে আবার Deploy করুন।' });
      const ip = clientIp(req);
      const wait = lockedFor(ip);
      if (wait > 0) return sendJson(res, 429, { error: 'অনেকবার ভুল হয়েছে। ' + Math.ceil(wait / 60000) + ' মিনিট পরে আবার চেষ্টা করুন।' });
      const body = await readJson(req, 4096);
      if (typeof body.password === 'string' && safeEq(body.password, ADMIN_PASSWORD)) {
        fails.delete(ip);
        const t = makeToken();
        return sendJson(res, 200, { token: t.token, expires: t.expires });
      }
      recordFail(ip);
      await new Promise(function (r) { setTimeout(r, 500); });
      return sendJson(res, 401, { error: 'পাসওয়ার্ড ঠিক নেই' });
    }

    if (!pathname.startsWith('/api/admin/')) return sendJson(res, 404, { error: 'Not found' });
    if (!isAuthed(req)) return sendJson(res, 401, { error: 'লগইন করুন' });

    if (req.method === 'GET' && pathname === '/api/admin/config') {
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/packages') {
      const body = await readJson(req, 128 * 1024);
      const cur = Object.assign({}, (config.prod || {}).ff, { packages: body.packages });
      const prod = Object.assign({}, config.prod, { ff: sanitizeProd(cur) });
      await commit(Object.assign({}, config, { prod: prod }), 'Update FF Like packages', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/product') {
      const body = await readJson(req, 128 * 1024);
      const p = PRODUCTS.filter(function (x) { return x.key === body.key; })[0];
      if (!p) return sendJson(res, 400, { error: 'প্রোডাক্ট পাওয়া যায়নি' });
      const patch = (body.patch && typeof body.patch === 'object') ? body.patch : {};
      const cur = Object.assign({}, (config.prod || {})[p.key]);
      ['name', 'title', 'pill', 'packages', 'rules'].forEach(function (f) {
        if (!(f in patch)) return;
        if (patch[f] === null || patch[f] === '') delete cur[f]; else cur[f] = patch[f];
      });
      const clean = sanitizeProd(cur);
      const prod = Object.assign({}, config.prod);
      if (Object.keys(clean).length) prod[p.key] = clean; else delete prod[p.key];
      await commit(Object.assign({}, config, { prod: Object.keys(prod).length ? prod : null }), 'Update product ' + p.key, [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/texts') {
      const body = await readJson(req, 32 * 1024);
      const T = Object.assign({}, config.texts);
      Object.keys(body.texts || {}).forEach(function (id) {
        const t = TEXTS.filter(function (x) { return x.id === id; })[0];
        if (!t) throw new Error('ভুল ফিল্ড');
        let v = String(body.texts[id] == null ? '' : body.texts[id]).trim().slice(0, t.max);
        if (t.url) v = cleanUrl(v);
        if (v) T[id] = v; else delete T[id];
      });
      await commit(Object.assign({}, config, { texts: Object.keys(T).length ? T : null }), 'Update texts', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/upload') {
      const body = await readJson(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 1024);
      if (IMG_KEYS.indexOf(body.kind) === -1) return sendJson(res, 400, { error: 'ভুল ধরন' });
      const kind = IMAGES[body.kind];
      const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
      if (!m) return sendJson(res, 400, { error: 'শুধু PNG, JPG বা WEBP ছবি দিন' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > MAX_UPLOAD_BYTES) return sendJson(res, 413, { error: 'ছবি ৩MB এর বেশি বড়' });
      const ext = detectImage(buf);
      if (!ext) return sendJson(res, 400, { error: 'ছবিটা ঠিক নেই' });
      const fname = kind.prefix + '-' + Date.now() + '.' + ext;
      const old = imgGet(config, body.kind);
      const next = Object.assign({}, config);
      imgSet(next, body.kind, fname);
      await commit(next, 'Update ' + kind.prefix, [{ name: fname, buf: buf }], old ? [old] : []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/quick') {
      const body = await readJson(req, 8 * 1024);
      const next = Object.assign({}, config, { quick: sanitizeQuick(body.items) });
      await commit(next, 'Update quick buttons', [], []);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/banner') {
      const body = await readJson(req, Math.ceil(MAX_UPLOAD_BYTES * 1.4) + 1024);
      const act = body.action;
      const list = bannerList().slice();
      const add = [], del = [];
      const idx = Number(body.index);
      const readImg = function () {
        const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.dataUrl || ''));
        if (!m) throw new Error('শুধু PNG, JPG বা WEBP ছবি দিন');
        const buf = Buffer.from(m[2], 'base64');
        if (buf.length > MAX_UPLOAD_BYTES) throw new Error('ছবি ৩MB এর বেশি বড়');
        const ext = detectImage(buf);
        if (!ext) throw new Error('ছবিটা ঠিক নেই');
        return { name: 'banner-' + Date.now() + '-' + Math.floor(Math.random() * 10000) + '.' + ext, buf: buf };
      };
      const okIdx = function (i) { return Number.isInteger(i) && i >= 0 && i < list.length; };
      if (act === 'add') {
        if (list.length >= MAX_BANNERS) throw new Error('সর্বোচ্চ ' + MAX_BANNERS + 'টি ব্যানার রাখা যাবে');
        const f = readImg(); add.push(f); list.push(f.name);
      } else if (act === 'replace') {
        if (!okIdx(idx)) throw new Error('ব্যানার পাওয়া যায়নি');
        const f = readImg(); add.push(f);
        const old = list[idx]; list[idx] = f.name;
        if (isUploaded(old)) del.push(old);
      } else if (act === 'delete') {
        if (list.length <= 1) throw new Error('কমপক্ষে ১টি ব্যানার রাখতে হবে');
        if (!okIdx(idx)) throw new Error('ব্যানার পাওয়া যায়নি');
        const old = list.splice(idx, 1)[0];
        if (isUploaded(old)) del.push(old);
      } else if (act === 'move') {
        const to = idx + (body.dir === 'up' ? -1 : 1);
        if (!okIdx(idx) || to < 0 || to >= list.length) throw new Error('সরানো যাচ্ছে না');
        const t = list[idx]; list[idx] = list[to]; list[to] = t;
      } else {
        throw new Error('ভুল কাজ');
      }
      const next = Object.assign({}, config, { banners: list });
      await commit(next, 'Update banners', add, del);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/reset') {
      const body = await readJson(req, 4096);
      const next = Object.assign({}, config);
      let del = [];
      if (body.kind === 'packages' || body.kind === 'product') {
        const key = body.kind === 'packages' ? 'ff' : body.key;
        const prod = Object.assign({}, config.prod);
        if (body.kind === 'packages') { const c = Object.assign({}, prod.ff); delete c.packages; if (Object.keys(c).length) prod.ff = c; else delete prod.ff; }
        else delete prod[key];
        next.prod = Object.keys(prod).length ? prod : null;
      } else if (body.kind === 'text') {
        const T = Object.assign({}, config.texts); delete T[body.id];
        next.texts = Object.keys(T).length ? T : null;
      } else if (body.kind === 'quick') {
        next.quick = null;
      } else if (body.kind === 'banners') {
        del = (config.banners || []).filter(isUploaded);
        next.banners = null;
      } else {
        if (IMG_KEYS.indexOf(body.kind) === -1) return sendJson(res, 400, { error: 'ভুল ধরন' });
        const old = imgGet(config, body.kind);
        if (old) del = [old];
        imgSet(next, body.kind, null);
      }
      await commit(next, 'Reset ' + String(body.kind), [], del);
      return sendJson(res, 200, currentView());
    }

    if (req.method === 'POST' && pathname === '/api/admin/resync') {
      ready = initStorage();
      await ready;
      return sendJson(res, 200, currentView());
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (e) {
    if (e && e.message === 'too_large') return sendJson(res, 413, { error: 'ডাটা অনেক বড়' });
    if (e && e.message === 'bad_json') return sendJson(res, 400, { error: 'ভুল ডাটা' });
    if (/Firebase service account|Firestore|Firebase service account key/i.test((e && e.message) || '')) {
      return sendJson(res, 503, { error: (e && e.message) || 'Firestore সংযোগ করা যাচ্ছে না' });
    }
    return sendJson(res, 400, { error: (e && e.message) || 'কিছু একটা সমস্যা হয়েছে' });
  }
}

// Webhook validation must not wait for optional GitHub/storage initialization.
const server = http.createServer((req, res) => {
  let requestPath = '';
  try { requestPath = decodeURI((req.url || '/').split('?')[0]).replace(/\/+$/, '') || '/'; }
  catch (_) { res.writeHead(400); return res.end('Bad Request'); }
  if (requestPath === '/webhooks/shop2topup') return handleShop2TopupWebhook(req, res);
  ready.then(function () { handle(req, res); }).catch(function () {
    try { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('500 Internal Server Error'); } catch (e) {}
  });
});

// Reachability acknowledgement only; unsigned events are never acted upon.
function handleShop2TopupWebhook(req, res) {
  const method = req.method || 'GET';
  if (method === 'GET' || method === 'HEAD') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    return res.end(method === 'HEAD' ? undefined : JSON.stringify({ success: true, endpoint: 'shop2topup-webhook', ready: true, processing: false }));
  }
  if (method !== 'POST') {
    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Allow': 'GET, HEAD, POST' });
    return res.end(JSON.stringify({ success: false, error: 'Method Not Allowed' }));
  }
  let received = 0, tooLarge = false;
  req.on('data', chunk => { received += chunk.length; if (received > 1024 * 1024) tooLarge = true; });
  req.on('end', () => {
    if (res.writableEnded) return;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify({ success: true, received: true, accepted: !tooLarge, processed: false, message: 'Webhook endpoint reachable; event processing is not enabled' }));
  });
  req.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ success: true, received: false, processed: false }));
    }
  });
}

let walletApiQueue = Promise.resolve();
function dispatchApi(req, res, pathname) {
  const needsSerialAccess = pathname.startsWith('/api/wallet/') ||
    pathname.startsWith('/api/admin/orders') ||
    pathname.startsWith('/api/admin/deposits');
  if (!needsSerialAccess) return handleApi(req, res, pathname);
  const task = walletApiQueue.then(function () { return handleApi(req, res, pathname); });
  walletApiQueue = task.catch(function () {});
  return task;
}

function handle(req, res) {
  let pathname;
  try {
    pathname = decodeURI(req.url.split('?')[0]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('400 Bad Request');
  }

  if (pathname.startsWith('/api/')) {
    return dispatchApi(req, res, pathname);
  }

  if (pathname === '/admin-money' || pathname === '/admin-money/') {
    const f = path.join(ROOT_DIR, 'admin-money.html');
    return fs.readFile(f, function (err, data) { if (err) { res.writeHead(404); return res.end('admin-money.html পাওয়া যায়নি'); } res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'], 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'X-Frame-Options': 'DENY' }); res.end(data); });
  }

  if (pathname === '/admin' || pathname === '/admin/') {
    const f = path.join(ROOT_DIR, 'admin.html');
    return fs.readFile(f, function (err, data) {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('admin.html পাওয়া যায়নি');
      }
      res.writeHead(200, {
        'Content-Type': MIME_TYPES['.html'],
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer'
      });
      res.end(data);
    });
  }

  if (pathname.startsWith('/uploads/')) {
    const name = pathname.slice('/uploads/'.length);
    if (!SAFE_FILE.test(name)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    return serveFile(path.join(UPLOAD_DIR, name), res, 'public, max-age=31536000, immutable');
  }

  if (pathname === '/' || pathname === '' || pathname === '/index.html' || pathname === '/FFX.html') {
    return sendHome(req, res);
  }

  const filePath = path.normalize(path.join(ROOT_DIR, pathname));
  const rel = path.relative(ROOT_DIR, filePath);
  const base = path.basename(filePath).toLowerCase();
  const insideData = filePath === DATA_DIR || filePath.startsWith(DATA_DIR + path.sep);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('403 Forbidden');
  }
  if (insideData || BLOCKED_NAMES.has(base) || base.startsWith('.') || rel.split(path.sep).some(function (p) { return p === 'node_modules' || p.startsWith('.'); })) {
    return sendHome(req, res);
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {

      return sendHome(req, res);
    }
    serveFile(filePath, res, 'public, max-age=3600');
  });
}

function serveFile(filePath, res, cache) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  const stream = fs.createReadStream(filePath);
  stream.on('open', () => {
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', cache || 'public, max-age=3600');
    stream.pipe(res);
  });
  stream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    } else {
      res.end();
    }
  });
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on port ${PORT}`);
  if (!ADMIN_PASSWORD) console.log('⚠️  FFX-PASS সেট করা নেই — /admin লগইন বন্ধ থাকবে');
  console.log(USE_GH ? 'Storage: GitHub (' + (GH_REPO || '?') + ' @ ' + GH_BRANCH + ')' : 'Storage: লোকাল (FFX-G সেট করা নেই)');
});
