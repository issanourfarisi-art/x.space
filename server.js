// روبوت الذهب - سيرفر التداول (بدون أي مكتبات خارجية، يحتاج Node 18 أو أحدث)
// يربط حساب MT5 عبر خدمة TradeSteady، ويشغّل الاستراتيجية 24 ساعة
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const APP_PASS = String(process.env.APP_PASSWORD || '').trim();
const TS_KEY = process.env.TS_API_KEY || '';
const TS_BASE_RAW = String(process.env.TS_BASE_URL || '').trim().replace(/\/+$/, '');
const TS_BASE = TS_BASE_RAW && !/^https?:\/\//i.test(TS_BASE_RAW) ? 'https://' + TS_BASE_RAW : TS_BASE_RAW;
const TS_ACCT = String(process.env.TS_ACCOUNT_ID || '').trim();
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const STEP_MS = Math.max(2000, +process.env.STEP_MS || 3000);

if (!APP_PASS || APP_PASS.length < 6) { console.error('لازم تحط APP_PASSWORD (6 حروف أو أكثر) - هذا قفل التطبيق لأنه يتحكم بأموالك'); process.exit(1); }

// ---------- الإعدادات والحالة ----------
const DEF = { symbols: ['XAUUSD', 'EURUSD', 'BTCUSD'], lot: 0.01, tpPct: 0.03, slPct: 0.06, maxTrades: 5, maxPerSymbol: 1, maxSpreadPct: 0.02, dailyLoss: 10, cooldown: 30, fast: 5, slow: 13, barSec: 10, minGapPct: 0.002, strategy: 'video', pendingDist: 0.60, initSL: 0, trailStart: 1, trailDist: 0.20 };
let S = load();
function load() { try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return { acct: null, running: false, cfg: { ...DEF }, day: null, week: null, stats: { total: 0, wins: 0 } }; } }
function save() { try { fs.writeFileSync(DATA, JSON.stringify(S)); } catch (e) { console.error('save', e.message); } }
S.cfg = { ...DEF, ...S.cfg };
S.cfg.initSL = 0; S.cfg.trailStart = 1; // بدون ستوب أولي، والتأمين يبدأ عند ربح 1 دولار
S.stats = { total: 0, wins: 0, ...S.stats };
// بعد أي تحديث أو إعادة تشغيل، الروبوت ما يشتغل لوحده. أنت تشغّله من التطبيق.
S.running = false;

// بيانات الحساب التجريبي من متغيرات Render، ولا تظهر أبدا في الواجهة
let CRED = {
  login: String(process.env.MT5_LOGIN || '').trim(),
  password: String(process.env.MT5_PASSWORD || ''),
  server: String(process.env.MT5_SERVER || '').trim()
};
const envReady = () => !!(TS_KEY && TS_BASE && TS_ACCT && CRED.login && CRED.password && CRED.server);
if (!S.unlinked && envReady()) S.acct = { id: TS_ACCT, region: 'TradeSteady', login: CRED.login, server: CRED.server };

const R = { connected: false, error: '', balance: 0, equity: 0, px: {}, symErr: {}, positions: [], orders: [], trailSL: {}, clearedSL: {}, diag: {}, guardLogAt: 0, strategyChosen: false, videoRetryAt: 0, log: [], closes: {}, lastBar: 0, lastTrade: {}, seen: {}, resolved: {}, bookRead: false, readyTrade: false, token: null, savedCred: false, fatal: false, nextConnectAt: 0, nextStepAt: 0 };
const log = m => { R.log.unshift({ t: Date.now(), m }); R.log.length = Math.min(R.log.length, 40); console.log(new Date().toISOString(), m); };
if (!envReady()) R.error = 'ناقص متغيرات الربط في Render';

// ---------- الاتصال بـ TradeSteady ----------
async function ts(method, p, opt = {}) {
  if (!TS_KEY || !TS_BASE || !TS_ACCT) throw new Error('ناقص متغيرات الربط في Render');
  const headers = { accept: 'application/json' };
  if (opt.auth === 'key') headers['X-API-Key'] = TS_KEY;
  else if (R.token) headers.Authorization = 'Bearer ' + R.token;
  if (opt.body !== undefined) headers['content-type'] = 'application/json';
  if (opt.idem) headers['Idempotency-Key'] = opt.idem;
  const r = await fetch(TS_BASE + p, { method, signal: AbortSignal.timeout(opt.timeout || 20000), headers, body: opt.body !== undefined ? JSON.stringify(opt.body) : undefined });
  const txt = await r.text(); let j = {}; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { detail: txt }; }
  if (r.status >= 400) {
    const e = new Error(j.detail || j.message || j.error || ('HTTP ' + r.status));
    e.status = r.status; e.code = j.error || ''; e.reason = j.reason || ''; e.retry = +r.headers.get('retry-after') || +j.retry_after || 0; e.body = j;
    throw e;
  }
  return j;
}
function friendly(e) {
  if (e.code === 'login_refused' || e.reason === 'INVALID_ACCOUNT' || e.code === 'broker_closed_session') return 'رفض السيرفر الدخول. تأكد من رقم الحساب التجريبي وكلمة المرور واسم السيرفر، ولا تعيد المحاولة واجد';
  if (e.code === 'unknown_server') return 'اسم السيرفر غير معروف عند خدمة الربط: ' + CRED.server;
  if (e.code === 'key_expired' || e.code === 'trial_ended') return 'انتهت تجربة خدمة الربط';
  if (e.code === 'quota_exhausted') return 'خلصت أوامر تجربة خدمة الربط';
  if (e.code === 'investor_mode') return 'الحساب للقراءة فقط، كلمة المرور ليست كلمة مرور التداول';
  if (e.code === 'not_confirmed') return 'الأمر يمكن تنفّذ لكن ما تأكد. شيّك الصفقات قبل ما تعيد';
  if (e.code === 'not_tradable') return 'الاتصال تم، لكن التداول ما تفعّل بعد. انتظر شوي';
  return e.message;
}
let connecting = null;
async function ensureSession(fresh = false, saveCred = false) {
  if (R.token && !fresh) return;
  if (connecting) return connecting;
  if (R.fatal && !saveCred) throw new Error(R.error || 'وقف الربط لين تصلح بيانات الحساب');
  if (Date.now() < R.nextConnectAt && !saveCred) throw new Error(R.error || 'ننتظر قبل إعادة الربط');
  connecting = (async () => {
    try {
      if (saveCred || !R.savedCred) {
        const saved = await ts('PUT', '/accounts/' + encodeURIComponent(TS_ACCT), { auth: 'key', timeout: 30000, body: { login: String(CRED.login), password: CRED.password, server: CRED.server, platform: 'mt5' } });
        R.savedCred = true;
        if (saved && saved.server_known === false) { const e = new Error('unknown server'); e.code = 'unknown_server'; throw e; }
      }
      const body = { account_id: TS_ACCT, magic: 777, label: 'GoldBot' };
      if (fresh) body.fresh = true;
      const s = await ts('POST', '/connect', { auth: 'key', timeout: 70000, body });
      if (!s.token) throw new Error('ما وصل رمز الجلسة من خدمة الربط');
      R.token = s.token;
      R.readyTrade = !!(s.session_ready && s.session_ready.trade);
      R.connected = true; R.error = ''; R.fatal = false;
      if (s.investor) { const e = new Error('investor'); e.code = 'investor_mode'; throw e; }
      log('تم ربط الحساب ' + CRED.login + ' على ' + CRED.server);
    } catch (e) {
      log('فشل الربط | status=' + (e.status || '') + ' code=' + (e.code || '') + ' reason=' + (e.reason || '') + ' | ' + e.message);
      R.connected = false; R.error = friendly(e);
      // غلط بالدخول أو انتهاء التجربة: ما نعيد المحاولة لوحدنا عشان ما ينقفل الحساب
      if (['login_refused', 'broker_closed_session', 'unknown_server', 'key_expired', 'trial_ended', 'investor_mode'].includes(e.code) || e.reason === 'INVALID_ACCOUNT' || e.status === 401 || e.status === 403) R.fatal = true;
      else R.nextConnectAt = Date.now() + Math.max(30, e.retry || 0) * 1000;
      throw new Error(R.error);
    } finally { connecting = null; }
  })();
  return connecting;
}
async function api(method, p, opt = {}) {
  await ensureSession();
  try { return await ts(method, p, opt); }
  catch (e) {
    if (e.status === 401 && e.code === 'no_session') {
      R.token = null; R.readyTrade = false;
      await ensureSession();
      return ts(method, p, opt);
    }
    if (e.status === 429) R.nextStepAt = Date.now() + Math.max(5, e.retry || 0) * 1000;
    log('فشل ' + method + ' ' + p + ' | status=' + (e.status || '') + ' code=' + (e.code || '') + ' | ' + e.message);
    throw new Error(friendly(e));
  }
}
async function refreshReady() {
  if (R.readyTrade) return true;
  try {
    const c = await api('GET', '/connection', { timeout: 20000 });
    R.connected = c.connected !== false;
    R.readyTrade = !!(c.session_ready && c.session_ready.trade);
  } catch { }
  return R.readyTrade;
}
async function link(b) {
  const login = String(b.login || '').trim(), password = String(b.password || ''), server = String(b.server || '').trim();
  if (!/^\d{4,12}$/.test(login) || !password || !server) throw new Error('عبّي رقم الحساب والباسورد واسم السيرفر');
  CRED = { login, password, server };
  S.acct = { id: TS_ACCT, region: 'TradeSteady', login, server };
  S.unlinked = false; S.running = false; S.day = null; S.week = null; S.stats = { total: 0, wins: 0 };
  R.closes = {}; R.seen = {}; R.resolved = {}; R.orders = []; R.trailSL = {}; R.token = null; R.savedCred = false; R.fatal = false; R.nextConnectAt = 0;
  save();
  await ensureSession(true, true);
}
async function unlink() {
  S.running = false;
  try { if (R.token) await ts('POST', '/disconnect', { timeout: 20000, body: {} }); } catch { }
  try { await ts('DELETE', '/accounts/' + encodeURIComponent(TS_ACCT), { auth: 'key', timeout: 20000 }); } catch { }
  R.token = null; R.savedCred = false; R.connected = false; R.readyTrade = false; R.positions = []; R.orders = []; R.trailSL = {};
  S.acct = null; S.unlinked = true; save(); log('تم فصل الحساب');
}
async function resolveSym(sym) {
  if (R.resolved[sym]) return R.resolved[sym];
  const r = await api('GET', '/symbols/resolve/' + encodeURIComponent(sym), { timeout: 20000 });
  const name = r.name || sym;
  R.resolved[sym] = name;
  return name;
}

// ---------- أدوات الاستراتيجية ----------
const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; const o = [e]; for (let i = 1; i < a.length; i++) { e = a[i] * k + e * (1 - k); o.push(e); } return o; };
function signal(sym) {
  const c = R.closes[sym] || [], { fast, slow, minGapPct } = S.cfg;
  if (c.length < slow + 3) return null;
  const f = ema(c, fast), s = ema(c, slow), n = c.length - 1;
  const gap = f[n] - s[n], min = c[n] * minGapPct / 100;
  if (f[n - 1] <= s[n - 1] && gap > min) return 'BUY';
  if (f[n - 1] >= s[n - 1] && gap < -min) return 'SELL';
  return null;
}
const dayKey = () => new Date().toISOString().slice(0, 10), weekKey = () => Math.floor((Date.now() / 864e5 + 3) / 7);
function rollover(bal) {
  if (!S.day || S.day.d !== dayKey()) { S.day = { d: dayKey(), bal }; save(); }
  if (!S.week || S.week.w !== weekKey()) { S.week = { w: weekKey(), bal }; save(); }
}
function trackClosed(pos) {
  const now = {}; pos.forEach(p => now[p.id] = p.profit || 0);
  for (const id in R.seen) if (!(id in now)) { const pr = R.seen[id]; S.stats.total++; if (pr > 0) S.stats.wins++; log(`أُغلقت صفقة ${pr >= 0 ? 'ربح' : 'خسارة'} ${pr.toFixed(2)}$`); save(); }
  R.seen = now;
}
async function order(type, sym) {
  const c = S.cfg, q = R.px[sym]; if (!q) throw new Error('ما فيه سعر للرمز ' + sym);
  if (!(await refreshReady())) throw new Error('الاتصال تم، لكن التداول ما تفعّل بعد. انتظر شوي');
  const px = type === 'BUY' ? q.ask : q.bid, d = type === 'BUY' ? 1 : -1;
  const dg = px > 500 ? 2 : px > 20 ? 3 : 5, tp = px * c.tpPct / 100, sl = px * c.slPct / 100;
  const brokerSym = await resolveSym(sym);
  await api('POST', '/orders', { timeout: 90000, idem: crypto.randomUUID(), body: { symbol: brokerSym, operation: type === 'BUY' ? 0 : 1, lots: c.lot, sl: +(px - d * sl).toFixed(dg), tp: +(px + d * tp).toFixed(dg), deviation: 100 } });
  R.lastTrade[sym] = Date.now(); log(`فُتحت صفقة ${type} ${sym} لوت ${c.lot}`);
}
async function closePos(id) {
  await api('POST', '/positions/' + encodeURIComponent(id) + '/close', { timeout: 90000, idem: crypto.randomUUID(), body: { deviation: 100 } });
  log('إغلاق صفقة ' + id);
}
async function closeAll() {
  const tickets = R.positions.map(p => p.id);
  if (!tickets.length) return;
  const r = await api('POST', '/positions/close', { timeout: 90000, idem: crypto.randomUUID(), body: { tickets } });
  log('إغلاق كل الصفقات');
  if (r && Array.isArray(r.failed) && r.failed.length) throw new Error('ما أُغلقت ' + r.failed.length + ' صفقة، شيّك الصفقات');
}

// ---------- استراتيجية الفيديو ----------
// زوج أوامر معلقة حول السعر، أول ما يتفعل واحد يلغى الثاني، صفقة وحدة بدون تعزيز.
// بدون ستوب لوز تحت الصفقة. إذا وصل الربح 1 دولار يظهر الستوب تحت الربح بشوي،
// ويتنقل معاه فوق، وإذا عكس يأمّن الربح اللي وصله. مو على نقطة الصفر.
const symMatch = (s, sym) => { const a = String(s || '').toUpperCase(), b = String(sym || '').toUpperCase(), r = String(R.resolved[sym] || '').toUpperCase(); return a === b || (!!r && a === r) || (!!b && a.startsWith(b)); };
const ordSide = o => { const s = String(o.type || o.side || '').toUpperCase(); return (o.operation === 4 || o.operation === '4' || s === '4' || (s.includes('BUY') && s.includes('STOP'))) ? 'BUY_STOP' : (o.operation === 5 || o.operation === '5' || s === '5' || (s.includes('SELL') && s.includes('STOP'))) ? 'SELL_STOP' : null; };
const arrOf = (r, keys) => Array.isArray(r) ? r : ((keys.map(k => r && r[k]).find(Array.isArray)) || []);
function parsePositions(r) {
  const arr = arrOf(r, ['positions', 'data', 'open_positions', 'items', 'result']);
  if (!R.diag.pos) { R.diag.pos = 1; log('شكل رد الصفقات: ' + (Array.isArray(r) ? 'array' : Object.keys(r || {}).join(',')) + ' عدد=' + arr.length + (arr[0] ? ' حقول=' + Object.keys(arr[0]).join(',') : '')); }
  return arr.map(x => { const s = String(x.side ?? x.type ?? x.operation ?? x.direction ?? '').toUpperCase(); return { id: x.ticket ?? x.id ?? x.position_id ?? x.positionId ?? x.order_id, type: (s === '0' || s.includes('BUY')) ? 'BUY' : (s === '1' || s.includes('SELL')) ? 'SELL' : s, symbol: String(x.symbol || x.instrument || x.name || '').toUpperCase(), volume: +(x.lots ?? x.volume ?? 0), openPrice: +(x.open_price ?? x.price_open ?? x.openPrice ?? x.price ?? 0), currentPrice: +(x.price_current ?? x.current_price ?? x.price ?? 0), profit: +(x.profit ?? x.pnl ?? 0), sl: +(x.sl ?? x.stop_loss ?? 0), tp: +(x.tp ?? x.take_profit ?? 0) }; });
}
async function fetchOrders() {
  const r = await api('GET', '/orders', { timeout: 20000 });
  const arr = arrOf(r, ['orders', 'pending', 'data', 'items', 'result']);
  if (!R.diag.ord) { R.diag.ord = 1; log('شكل رد الأوامر: ' + (Array.isArray(r) ? 'array' : Object.keys(r || {}).join(',')) + ' عدد=' + arr.length + (arr[0] ? ' حقول=' + Object.keys(arr[0]).join(',') : '')); }
  R.orders = arr.map(x => { const op = x.operation ?? x.type; return { id: x.ticket ?? x.id ?? x.order_id ?? x.orderId, type: String(x.type || x.side || x.operation || '').toUpperCase(), side: String(x.side || '').toUpperCase(), operation: isNaN(+op) ? x.operation : +op, symbol: String(x.symbol || x.instrument || x.name || '').toUpperCase(), volume: +(x.lots ?? x.volume ?? 0), price: +(x.price ?? x.open_price ?? x.price_open ?? x.priceOpen ?? 0), sl: +(x.sl ?? x.stop_loss ?? 0), tp: +(x.tp ?? x.take_profit ?? 0) }; });
  return R.orders;
}
async function cancelOrder(id) {
  await api('DELETE', '/orders/' + encodeURIComponent(id), { timeout: 60000, idem: crypto.randomUUID() });
  log('أُلغي أمر معلق ' + id);
}
async function placePending(side, sym, price, sl) {
  const brokerSym = await resolveSym(sym);
  const dg = price > 500 ? 2 : price > 20 ? 3 : 5;
  await api('POST', '/orders', { timeout: 90000, idem: crypto.randomUUID(), body: { symbol: brokerSym, operation: side === 'BUY_STOP' ? 4 : 5, lots: S.cfg.lot, price: +price.toFixed(dg), sl: +sl.toFixed(dg), tp: 0, deviation: 100 } });
  log(`انحط ${side} ${sym} عند ${price.toFixed(dg)} ${sl ? 'ستوب ' + sl.toFixed(dg) : 'بدون ستوب أولي'} لوت ${S.cfg.lot}`);
}
async function trailPosition(p, q) {
  const c = S.cfg, isBuy = p.type.includes('BUY');
  const cur = isBuy ? q.bid : q.ask;
  const move = isBuy ? cur - p.openPrice : p.openPrice - cur;
  const vol = p.volume || c.lot;
  const profitNow = move * vol * 100; // ذهب: لوت 0.01 وحركة 1.00 تساوي ربح 1 دولار
  if (profitNow < 1) {
    // ما نبي ستوب لوز تحت الصفقة. إذا فيه ستوب قديم بجهة الخسارة نشيله مرة وحدة.
    const lossSL = p.sl && (isBuy ? p.sl < p.openPrice : p.sl > p.openPrice);
    if (lossSL && !R.clearedSL[p.id]) {
      R.clearedSL[p.id] = 1;
      try { await api('PATCH', '/positions/' + encodeURIComponent(p.id), { timeout: 60000, idem: crypto.randomUUID(), body: { sl: 0 } }); R.trailSL[p.id] = 0; log('شلت الستوب الأولي من الصفقة ' + p.id); }
      catch (e) { log('تعذر شيل الستوب الأولي: ' + e.message); }
    }
    return; // التأمين ما يبدأ إلا عند ربح 1 دولار
  }
  const desired = isBuy ? cur - c.trailDist : cur + c.trailDist; // تحت الربح بشوي ويتنقل معاه
  const curSL = p.sl || R.trailSL[p.id] || 0;
  if (isBuy && curSL && desired <= curSL + 0.01) return; // الستوب ما يرجع ورا أبدا
  if (!isBuy && curSL && desired >= curSL - 0.01) return;
  if (isBuy && desired >= q.bid) return;
  if (!isBuy && desired <= q.ask) return;
  const dg = p.openPrice > 500 ? 2 : p.openPrice > 20 ? 3 : 5;
  try {
    await api('PATCH', '/positions/' + encodeURIComponent(p.id), { timeout: 60000, idem: crypto.randomUUID(), body: { sl: +desired.toFixed(dg) } });
    R.trailSL[p.id] = +desired.toFixed(dg);
    log(`تأمّن الربح: تحرك الستوب إلى ${desired.toFixed(dg)}`);
  } catch (e) { log('تعذر تحريك الستوب: ' + e.message); }
}
async function videoTrade(pos) {
  const c = S.cfg;
  const sym = c.symbols.includes('XAUUSD') ? 'XAUUSD' : c.symbols[0];
  const q = R.px[sym]; if (!q) return;
  if ((q.ask - q.bid) > q.bid * c.maxSpreadPct / 100) return; // سبريد واسع، ننتظر
  let orders;
  try { orders = await fetchOrders(); } catch (e) { log('تعذر قراءة الأوامر المعلقة: ' + e.message); return; }
  const myPos = pos.filter(p => symMatch(p.symbol, sym));
  const myOrd = orders.filter(o => symMatch(o.symbol, sym));
  if (myPos.length) {
    // تفعل واحد: الثاني يلغى على طول، وبعدها نأمّن الربح بس. ما فيه تعزيز ولا زوج جديد.
    for (const o of myOrd) { try { await cancelOrder(o.id); } catch (e) { log('تعذر إلغاء الأمر العكسي: ' + e.message); } }
    for (const p of myPos) await trailPosition(p, q);
    return;
  }
  if (pos.length) {
    // فيه صفقة مفتوحة ولو اسم رمزها مختلف. ما نحط زوج جديد والأولى ما خلصت.
    if (Date.now() - R.guardLogAt > 60000) { R.guardLogAt = Date.now(); log('فيه صفقة مفتوحة (' + pos.map(p => p.symbol || '?').join(',') + ') ما أحط زوج معلق جديد'); }
    return;
  }
  if (orders.length && !myOrd.length) {
    if (Date.now() - R.guardLogAt > 60000) { R.guardLogAt = Date.now(); log('فيه أمر معلق برمز مختلف (' + orders.map(o => o.symbol || '?').join(',') + ') ما أحط زوج جديد'); }
    return;
  }
  const buys = myOrd.filter(o => ordSide(o) === 'BUY_STOP'), sells = myOrd.filter(o => ordSide(o) === 'SELL_STOP');
  if (buys.length && sells.length && myOrd.length === 2) {
    if (myOrd.some(o => o.sl)) {
      // زوج قديم عليه ستوب أولي: نلغيه، والدورة الجاية ينحط زوج بدون ستوب
      for (const o of myOrd) { try { await cancelOrder(o.id); } catch (e) { log('تعذر إلغاء الزوج القديم: ' + e.message); } }
    }
    return; // الزوج موجود وننتظر التفعيل
  }
  if (myOrd.length) {
    // أي أمر زايد أو وحيد أو ما تعرفنا على نوعه: نلغيه وما نحط فوقه
    for (const o of myOrd) { try { await cancelOrder(o.id); } catch (e) { log('تعذر إلغاء الأمر الزايد: ' + e.message); } }
    return;
  }
  if (Date.now() < R.videoRetryAt) return;
  // شيك أخير طازج قبل وضع الزوج، عشان ما نحط والأولى توها متفعلّة
  try {
    const fresh = parsePositions(await api('GET', '/positions', { timeout: 20000 }));
    if (fresh.length) { R.positions = fresh; return; }
  } catch (e) { log('تعذر التأكد من الصفقات قبل وضع الزوج: ' + e.message); return; }
  const buyPx = q.ask + c.pendingDist, sellPx = q.bid - c.pendingDist;
  let placedBuy = false;
  try {
    await placePending('BUY_STOP', sym, buyPx, 0); placedBuy = true;
    await placePending('SELL_STOP', sym, sellPx, 0);
  } catch (e) {
    R.videoRetryAt = Date.now() + 10000;
    log('تعذر وضع زوج الأوامر: ' + e.message);
    if (placedBuy) { try { const oo = await fetchOrders(); for (const o of oo.filter(o => symMatch(o.symbol, sym))) await cancelOrder(o.id); } catch { } }
  }
}

async function trade(info, pos) {
  const c = S.cfg;
  if (info.equity - S.day.bal <= -c.dailyLoss) { S.running = false; save(); log(`⛔ وصلت حد الخسارة اليومي (${c.dailyLoss}$) - توقف الروبوت`); return; }
  if (c.strategy === 'video') return videoTrade(pos);
  for (const sym of c.symbols) {
    const q = R.px[sym]; if (!q) continue;
    if (pos.length >= c.maxTrades) return;
    if (pos.filter(p => p.symbol === sym || p.symbol === R.resolved[sym]).length >= c.maxPerSymbol) continue;
    if ((q.ask - q.bid) > q.bid * c.maxSpreadPct / 100) continue;
    if (Date.now() - (R.lastTrade[sym] || 0) < c.cooldown * 1000) continue;
    const sg = signal(sym);
    if (sg) { try { await order(sg, sym); pos.push({ symbol: sym }); } catch (e) { R.lastTrade[sym] = Date.now(); log(`تعذر فتح ${sym}: ${e.message}`); } }
  }
}
let busy = false;
async function step() {
  if (!S.acct || busy || Date.now() < R.nextStepAt) return; busy = true;
  try {
    const c = S.cfg;
    await ensureSession();
    const info = await api('GET', '/account', { timeout: 20000 });
    const posRes = await api('GET', '/positions', { timeout: 20000 });
    const pos = parsePositions(posRes);
    R.bookRead = !!(posRes && (posRes.book_read === true || posRes.book_read === 'true' || posRes.bookRead === true));
    R.connected = true; R.error = R.readyTrade ? '' : 'الاتصال تم، ننتظر تفعيل التداول';
    R.balance = +info.balance || 0; R.equity = +info.equity || 0;
    rollover(R.balance);
    if (R.bookRead) trackClosed(pos);
    R.positions = pos;
    const newBar = Date.now() - R.lastBar >= c.barSec * 1000;
    try {
      const qr = await api('POST', '/quotes', { timeout: 20000, body: { symbols: c.symbols } });
      const quotes = qr.quotes || {};
      for (const sym of c.symbols) {
        const pr = quotes[sym];
        if (pr && pr.bid && pr.ask) {
          R.px[sym] = { bid: +pr.bid, ask: +pr.ask }; delete R.symErr[sym];
          if (newBar) { const a = (R.closes[sym] = R.closes[sym] || []); a.push((+pr.bid + +pr.ask) / 2); if (a.length > 200) a.shift(); }
        } else { R.symErr[sym] = 'ما وصل سعر'; delete R.px[sym]; }
      }
    } catch (e) {
      for (const sym of c.symbols) { R.symErr[sym] = e.message; delete R.px[sym]; }
    }
    if (newBar) R.lastBar = Date.now();
    await refreshReady();
    if (R.readyTrade) R.error = '';
    if (S.running && R.bookRead && R.readyTrade) await trade({ equity: R.equity }, pos);
  } catch (e) { R.connected = false; R.error = e.message; } finally { busy = false; }
}
setInterval(step, STEP_MS);
step();

// ---------- واجهة التطبيق ----------
function status() {
  const p = R.positions;
  return {
    linked: !!S.acct, strategyChosen: R.strategyChosen, acct: S.acct && { login: S.acct.login, server: S.acct.server, id: S.acct.id, region: S.acct.region }, connected: R.connected, error: R.error, running: S.running,
    balance: R.balance, equity: R.equity, prices: S.cfg.symbols.map(sy => ({ symbol: sy, bid: R.px[sy] && R.px[sy].bid, ask: R.px[sy] && R.px[sy].ask, err: R.symErr[sy] || '' })), cfg: S.cfg,
    today: S.day ? R.balance - S.day.bal : 0, week: S.week ? R.balance - S.week.bal : 0,
    total: S.stats.total, wins: S.stats.wins,
    positions: p.map(x => ({ id: x.id, type: x.type, symbol: x.symbol, volume: x.volume, open: x.openPrice, now: x.currentPrice, profit: x.profit, sl: x.sl || 0 })),
    pending: R.orders.map(o => ({ id: o.id, type: ordSide(o) || o.type, symbol: o.symbol, volume: o.volume, price: o.price, sl: o.sl })),
    log: R.log
  };
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
const NUM = { lot: [0.01, 10], tpPct: [0.005, 5], slPct: [0.005, 10], maxTrades: [1, 30], maxPerSymbol: [1, 10], maxSpreadPct: [0.001, 2], dailyLoss: [1, 100000], cooldown: [1, 3600], pendingDist: [0.05, 5], initSL: [0.05, 10], trailStart: [0.05, 10], trailDist: [0.01, 5] };

const STRATEGY_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>اختيار الاستراتيجية</title>
<style>body{font-family:system-ui;background:#0b0f14;color:#eee;margin:0;padding:20px}button{display:block;width:100%;padding:16px;margin:12px 0;font-size:18px;border-radius:12px;border:1px solid #333;background:#16202b;color:#eee}button.on{background:#0e5c3a}input{width:100%;padding:14px;font-size:17px;border-radius:12px;border:1px solid #333;background:#111;color:#eee;box-sizing:border-box}.n{color:#9fb3c8;line-height:1.9}</style></head><body>
<h2>اختيار الاستراتيجية</h2><p><a href="/" style="color:#7cc4ff">رجوع للروبوت</a></p>
<input id="pass" type="password" placeholder="كلمة مرور التطبيق">
<button id="bv" onclick="setS('video')">استراتيجية الفيديو<br><small>أمرين معلقين حول السعر</small></button>
<button id="be" onclick="setS('ema')">الاستراتيجية القديمة</button>
<p id="msg"></p>
<p class="n">استراتيجية الفيديو:<br>مسافة كل أمر عن السعر: 0.60<br>بدون ستوب لوز تحت الصفقة<br>التأمين يبدأ عند ربح 1 دولار<br>الستوب تحت الربح بشوي ويتنقل معاه فوق<br>إذا عكس يأمّن الربح اللي وصله، مو على نقطة الصفر<br>صفقة وحدة، وبدون تعزيز</p>
<script>
const pass=document.getElementById('pass');pass.value=localStorage.getItem('goldbot_pass')||'';
async function call(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'x-pass':pass.value,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});if(!r.ok)throw new Error('كلمة المرور غلط أو السيرفر ما رد');return r.json();}
async function load(){try{const s=await call('/api/status');document.getElementById('bv').className=s.cfg.strategy==='video'?'on':'';document.getElementById('be').className=s.cfg.strategy==='ema'?'on':'';document.getElementById('msg').textContent='الشغالة الحين: '+(s.cfg.strategy==='video'?'استراتيجية الفيديو':'الاستراتيجية القديمة');}catch(e){document.getElementById('msg').textContent=e.message;}}
async function setS(s){localStorage.setItem('goldbot_pass',pass.value);try{await call('/api/settings',{strategy:s});await load();}catch(e){document.getElementById('msg').textContent=e.message;}}
pass.onchange=load;load();
</script></body></html>`;

const APP_PAGE = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SLAYER</title>
<style>
*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,Arial;background:linear-gradient(180deg,#eaf2fb 0%,#f4f8fc 45%,#eef4fa 100%);color:#10233f;padding-bottom:104px}
.wrap{max-width:560px;margin:0 auto;padding:14px 14px 30px}
button{font-family:inherit;cursor:pointer}
header{position:relative;text-align:center;padding:6px 0 10px}
.topicons{position:absolute;left:2px;top:8px;color:#5b6b82;font-size:19px;letter-spacing:8px}
h1{margin:0;font-size:27px;font-weight:900;letter-spacing:1.5px;color:#12325e}
.acctsub{color:#7a8799;font-size:12.5px;margin-top:2px;direction:ltr}
.pills{display:flex;justify-content:space-between;gap:10px;margin:12px 0 10px}
.pill{flex:1;text-align:center;padding:10px 8px;border-radius:999px;font-size:14px;font-weight:700;background:#e8eef6;color:#42536b;border:1px solid #dbe5f1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.pill.orange{background:linear-gradient(180deg,#ffb020,#f59e0b);color:#fff;border-color:#f59e0b;box-shadow:0 6px 16px rgba(245,158,11,.35)}
.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#2563eb;margin-left:6px}
.banner{text-align:center}.banner span{display:inline-block;background:linear-gradient(180deg,#17b978,#0e9f6e);color:#fff;font-weight:800;font-size:13.5px;padding:7px 16px;border-radius:999px;box-shadow:0 6px 16px rgba(14,159,110,.3)}
.platform{text-align:center;color:#7a8799;font-size:12px;margin:8px 0 12px}
.balance{position:relative;overflow:hidden;background:radial-gradient(130% 170% at 88% 0%,#274b7a 0%,#12294d 42%,#08172e 100%);border-radius:24px;padding:18px 18px 14px;color:#fff;box-shadow:0 18px 36px rgba(10,30,60,.35)}
.balance:after{content:"";position:absolute;inset:auto -10% -46% -10%;height:70%;background:repeating-linear-gradient(115deg,rgba(255,255,255,.055) 0 2px,transparent 2px 26px);pointer-events:none}
.avatar{position:absolute;left:16px;top:52px;width:58px;height:58px;border-radius:50%;background:#eaf2fb;display:flex;align-items:center;justify-content:center;font-size:30px;box-shadow:0 8px 20px rgba(0,0,0,.35);z-index:1}
.ballabel{font-size:13px;color:#c9d8ee}.ballabel i{display:inline-block;width:7px;height:7px;border-radius:50%;background:#fff;margin-left:6px}
.money{font-size:37px;font-weight:900;direction:ltr;text-align:right;margin:2px 0 8px;letter-spacing:.3px}
.money small{font-size:19px;font-weight:800}
.runpill{display:inline-block;background:rgba(255,255,255,.13);border:1px solid rgba(255,255,255,.22);padding:5px 12px;border-radius:999px;font-size:12.5px;font-weight:700}
.runpill i{display:inline-block;width:8px;height:8px;border-radius:50%;background:#22c55e;margin-left:6px}
.runpill.off i{background:#f59e0b}
.eq{color:#c9d8ee;font-size:12.5px;margin-right:10px;direction:ltr;display:inline-block}
.bstats{position:relative;z-index:1;display:grid;grid-template-columns:1fr 1fr 1fr;gap:9px;margin-top:16px}
.bstat{background:#fff;border-radius:15px;padding:10px 6px;text-align:center;color:#10233f}
.bstat .l{color:#7a8799;font-size:11.5px;font-weight:700}.bstat .v{font-weight:900;font-size:16px;margin-top:3px;direction:ltr}
.green{color:#0e9f6e}.red{color:#dc2626}
.goldrow{display:flex;justify-content:space-between;align-items:center;padding:16px 4px 6px}
.goldname{font-weight:900;font-size:17px}.goldname small{color:#7a8799;font-weight:700}
.goldsub{color:#7a8799;font-size:12px;margin-top:3px;direction:ltr;text-align:right}
.goldpx{color:#2563eb;font-size:29px;font-weight:900;direction:ltr}
.live{color:#0e9f6e;font-size:12px;font-weight:700;text-align:left;margin-top:2px}
.card{background:#fff;border:1px solid #e1eaf4;border-radius:20px;padding:16px;margin:12px 0;box-shadow:0 10px 26px rgba(18,50,94,.07)}
h2{font-size:17px;margin:0 0 4px;font-weight:900}.hint{color:#7a8799;font-size:13px;line-height:1.7;margin:0 0 10px}
.stratgrid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.strat{background:#f6f9fc;border:2px solid #dbe5f1;border-radius:16px;padding:13px 11px;text-align:right;color:#10233f}
.strat b{display:block;font-size:14px}.strat span{display:block;color:#7a8799;font-size:12px;line-height:1.7;margin-top:4px}
.strat.on{border-color:#0e9f6e;background:#e9f9f1;box-shadow:0 8px 20px rgba(14,159,110,.18)}
.strat.on b{color:#0b7a55}
.sechead{display:flex;justify-content:space-between;align-items:center;margin:16px 2px 10px}
.sechead .t{font-weight:900;font-size:16.5px}
.statuspill{background:#e9f9f1;color:#0b7a55;font-size:12px;font-weight:800;padding:5px 11px;border-radius:999px}
.statuspill.off{background:#eef2f7;color:#7a8799}
.runbtns{display:grid;grid-template-columns:1fr 1fr;gap:11px}
.runbtn{border:0;border-radius:16px;padding:15px 8px;color:#fff;font-size:16.5px;font-weight:900;line-height:1.35;box-shadow:0 12px 24px rgba(18,50,94,.16)}
.runbtn small{display:block;font-size:12px;font-weight:700;opacity:.92}
.start{background:linear-gradient(180deg,#17c964,#0e9f6e)}
.start:disabled{background:#a9c4b4;cursor:not-allowed;box-shadow:none}
.stop{background:linear-gradient(180deg,#1b3358,#0d1f3c)}
.stop:disabled{opacity:.88;cursor:not-allowed}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:16px 0 4px;text-align:center}
.stat{background:#fff;border:1px solid #e1eaf4;border-radius:16px;padding:11px 3px}
.stat .ic{font-size:17px}.stat .l{color:#7a8799;font-size:11px;font-weight:700;margin-top:2px}.stat .v{font-weight:900;font-size:14.5px;margin-top:2px;direction:ltr}
.count{display:inline-block;background:#2563eb;color:#fff;border-radius:999px;min-width:24px;text-align:center;padding:1px 7px;font-size:12.5px;margin-right:6px}
.row{display:flex;justify-content:space-between;align-items:center;gap:10px;background:#f8fbfe;border:1px solid #e6eef7;border-radius:15px;padding:12px;margin:9px 0}
.sym{font-weight:900;direction:ltr;text-align:right}
.badge{display:inline-block;border-radius:7px;padding:2px 8px;font-size:11px;font-weight:900;color:#fff;vertical-align:middle}
.badge.buy{background:#0e9f6e}.badge.sell{background:#dc2626}.badge.pend{background:#f59e0b}
.small{color:#7a8799;font-size:12px;line-height:1.7}
.profit{font-weight:900;direction:ltr;text-align:left}
.mini{padding:6px 12px;border-radius:999px;border:1px solid #fecaca;background:#fff1f2;color:#dc2626;font-weight:800;font-size:12.5px;margin-top:5px}
input,select{width:100%;padding:13px;border-radius:13px;border:1px solid #dbe5f1;background:#f8fbfe;color:#10233f;font-size:16px;margin:6px 0}
.bluebtn{width:100%;padding:14px;border:0;border-radius:15px;background:#2563eb;color:#fff;font-size:16px;font-weight:900;margin-top:8px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:10px}
.buybtn{background:#0e9f6e;color:#fff;border:0;border-radius:15px;padding:14px;font-size:16px;font-weight:900}
.sellbtn{background:#dc2626;color:#fff;border:0;border-radius:15px;padding:14px;font-size:16px;font-weight:900}
.log{font-size:13.5px;line-height:1.85}.log div{border-bottom:1px solid #edf2f8;padding:7px 0}.log time{color:#93a3b8;margin-left:8px}
#msg{text-align:center;color:#0b7a55;min-height:26px;line-height:1.8;font-weight:700}.err{color:#dc2626!important}
.center{text-align:center}a{color:#2563eb}[hidden]{display:none!important}
nav{position:fixed;bottom:0;left:50%;transform:translateX(-50%);width:100%;max-width:560px;background:#fff;border-top:1px solid #e1eaf4;display:grid;grid-template-columns:repeat(5,1fr);padding:8px 6px 12px;z-index:50;box-shadow:0 -10px 28px rgba(18,50,94,.1)}
nav button{background:none;border:0;color:#7a8799;font-size:11.5px;font-weight:700;line-height:1.5}
nav button .ic{display:block;font-size:20px}
nav button.on{color:#2563eb}
nav .centerbtn .ic{width:56px;height:56px;margin:-26px auto 2px;border-radius:50%;background:linear-gradient(180deg,#2f7df6,#1b5fd0);color:#fff;display:flex;align-items:center;justify-content:center;font-size:25px;box-shadow:0 12px 24px rgba(37,99,235,.4);border:4px solid #fff}
</style></head><body><div class="wrap" id="top">
<header><div class="topicons">☀ ⚙</div><h1>SLAYER</h1><div class="acctsub" id="acct">—</div></header>
<div class="pills"><div class="pill"><span class="dot"></span>حساب MT5</div><div class="pill orange" id="brokerPill">✓ الوسيط</div></div>
<div class="banner"><span>⚡ تداول خاطف فائق السرعة (بيع وشراء) ⚡</span></div>
<div class="platform" id="platformLine">منصة SLAYER</div>

<section class="card" id="lock"><h2>كلمة مرور التطبيق</h2><p class="hint">اكتبها مرة وحدة، وتنحفظ بجوالك.</p><input id="pass" type="password" placeholder="كلمة مرور التطبيق" autocomplete="current-password" autocapitalize="off" autocorrect="off" spellcheck="false"><button class="bluebtn" id="loginBtn" onclick="savePass()">دخول</button><p id="lockMsg" style="text-align:center;color:#dc2626;font-weight:800;min-height:26px;line-height:1.8;margin:10px 0 0"></p></section>

<main id="app" hidden>
<section class="balance">
<div class="avatar">🤖</div>
<div class="ballabel"><i></i>رصيد الحساب</div>
<div class="money"><small>USD</small> <span id="bal">0.00</span></div>
<span class="runpill off" id="runPill"><i></i><span id="runPillText">الروبوت واقف</span></span><span class="eq" id="eq">Equity $0.00</span>
<div class="bstats">
<div class="bstat"><div class="l">💰 الرصيد</div><div class="v" id="bal2">$0.00</div></div>
<div class="bstat"><div class="l">📈 إجمالي الأرباح</div><div class="v green" id="weekBal">+$0.00</div></div>
<div class="bstat"><div class="l">🎯 نسبة الربح</div><div class="v green" id="winBal">0%</div></div>
</div></section>

<div class="goldrow"><div><div class="goldname">الذهب مقابل الدولار <small>(XAU/USD)</small></div><div class="goldsub" id="goldSub">MT5</div></div>
<div><div class="goldpx" id="goldPx">$0.000</div><div class="live">● نشط وتحديث حي</div></div></div>

<section class="card" id="robotSec"><h2>اختر الاستراتيجية قبل التشغيل</h2><p class="hint">اختر أول، وبعدها يفتح لك زر بدء تشغيل الروبوت.</p>
<div class="stratgrid">
<button class="strat" id="cardVideo" onclick="choose('video')"><b>استراتيجية الفيديو</b><span>أمرين معلقين حول السعر، بدون ستوب لوز تحت الصفقة، والتأمين عند ربح 1 دولار ويتنقل مع الربح.</span></button>
<button class="strat" id="cardEma" onclick="choose('ema')"><b>الاستراتيجية القديمة</b><span>تقاطع المتوسطات على الرموز المختارة، مع هدف وستوب من الإعدادات.</span></button>
</div></section>

<div class="sechead"><div class="t">⚡ مربع تشغيل الروبوت</div><div class="statuspill off" id="runStatus">الروبوت واقف</div></div>
<div class="runbtns">
<button class="runbtn start" id="startBtn" onclick="startBot()" disabled>▶ بدء تشغيل الروبوت<small id="startSub">اختر الاستراتيجية أول</small></button>
<button class="runbtn stop" id="stopBtn" onclick="stopBot()" disabled>■ إيقاف الروبوت<small>إيقاف الصفقات فوراً</small></button>
</div>

<div class="stats">
<div class="stat"><div class="ic">📊</div><div class="l">أرباح اليوم</div><div class="v green" id="today">+$0.00</div></div>
<div class="stat"><div class="ic">📈</div><div class="l">أرباح الأسبوع</div><div class="v green" id="week">+$0.00</div></div>
<div class="stat"><div class="ic">💱</div><div class="l">الصفقات</div><div class="v" id="total">0</div></div>
<div class="stat"><div class="ic">🎯</div><div class="l">نسبة النجاح</div><div class="v" id="win">0%</div></div>
</div>

<section class="card" id="tradeSec"><h2>الصفقات الجارية<span class="count" id="posCount">0</span></h2><p class="hint" id="posHint">مراقبة حية لحظية ومباشرة</p><div id="positions"></div>
<button class="bluebtn" style="background:#0d1f3c" onclick="closeAll()">إغلاق كل الصفقات</button></section>

<section class="card"><h2>الأوامر المعلّقة<span class="count" id="pendCount">0</span></h2><div id="pending"></div></section>
<section class="card"><h2>الأسعار المباشرة</h2><div id="prices"></div></section>

<section class="card"><h2>تداول يدوي</h2><select id="manualSym"></select><div class="two"><button class="buybtn" onclick="manual('BUY')">شراء</button><button class="sellbtn" onclick="manual('SELL')">بيع</button></div></section>

<section class="card" id="settingsSec"><h2>الإعدادات</h2><label class="small">حجم اللوت</label><input id="lot" type="number" step="0.01" min="0.01"><button class="bluebtn" onclick="saveLot()">حفظ اللوت</button></section>

<section class="card"><h2>ربط الحساب</h2><div id="linkForm">
<input id="login" inputmode="numeric" placeholder="رقم الحساب"><input id="mpass" type="password" placeholder="كلمة مرور التداول"><input id="server" placeholder="اسم السيرفر">
<button class="bluebtn" onclick="linkAcct()">ربط الحساب</button></div>
<button class="bluebtn" style="background:#dc2626" id="unlinkBtn" onclick="unlinkAcct()" hidden>فصل الحساب</button></section>

<section class="card" id="historySec"><h2>السجل</h2><div class="log" id="log"></div></section>
<p class="center small"><a href="/old.html">الواجهة القديمة</a></p>
</main>
<p id="msg"></p>
</div>

<nav>
<button class="on" onclick="go('top')"><span class="ic">🏠</span>الرئيسية</button>
<button onclick="go('robotSec')"><span class="ic">🤖</span>الروبوت</button>
<button class="centerbtn" onclick="go('tradeSec')"><span class="ic">💱</span>تداول</button>
<button onclick="go('historySec')"><span class="ic">🕐</span>التاريخ</button>
<button onclick="go('settingsSec')"><span class="ic">⚙</span>الإعدادات</button>
</nav>

<script>window.addEventListener('error',function(e){var m=document.getElementById('lockMsg');if(m&&!m.textContent)m.textContent='صار خطأ بالصفحة: '+(e.message||'');});</script>
<script>
var chosen=null,last=null,lotSet=false;
function storeGet(){try{return localStorage.getItem('goldbot_pass')||'';}catch(e){return '';}}
function storeSet(v){try{localStorage.setItem('goldbot_pass',v);}catch(e){}}
var passEl=document.getElementById('pass');passEl.value=storeGet();
function el(id){return document.getElementById(id);}
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function fmt(n){return (+n||0).toFixed(2);}
function fmtPx(n){n=+n||0;return n<10?n.toFixed(5):n<1000?n.toFixed(3):n.toFixed(2);}
function signed(n){n=+n||0;return (n>=0?'+$':'-$')+fmt(Math.abs(n));}
function msg(t,err){el('msg').textContent=t||'';el('msg').className=err?'err':'';var lm=el('lockMsg');if(lm)lm.textContent=err?(t||''):'';}
function go(id){var x=el(id);if(x)x.scrollIntoView({behavior:'smooth',block:'start'});}
async function call(path,body){var r=await fetch(path,{method:body?'POST':'GET',headers:{'x-pass':encodeURIComponent(passEl.value.trim()),'content-type':'application/json'},body:body?JSON.stringify(body):undefined});var j={};try{j=await r.json();}catch(e){}if(r.status===401)throw new Error('كلمة المرور غلط، تأكد منها');if(!r.ok)throw new Error(j.error||'السيرفر ما رد');return j;}
async function savePass(){passEl.value=passEl.value.trim();if(!passEl.value){msg('اكتب كلمة المرور أول',true);return;}storeSet(passEl.value);var b=el('loginBtn');b.disabled=true;b.textContent='جاري الدخول...';msg('');try{await load();}finally{b.disabled=false;b.textContent='دخول';}}
passEl.addEventListener('keydown',function(e){if(e.key==='Enter')savePass();});
async function load(){if(!passEl.value.trim()){el('lock').hidden=false;el('app').hidden=true;return;}try{var s=await call('/api/status');el('lock').hidden=true;el('app').hidden=false;render(s);msg('');}catch(e){el('lock').hidden=false;el('app').hidden=true;msg(e.message||'ما قدرنا ندخل، حاول مرة ثانية',true);}}
function render(s){last=s;
 var server=s.acct?s.acct.server:'';
 el('acct').textContent=s.acct?(server+' - #'+s.acct.login):'ما فيه حساب مربوط';
 el('brokerPill').textContent='✓ '+(server||'الوسيط');
 el('platformLine').innerHTML='منصة SLAYER'+(server?' · <span dir="ltr">'+esc(server)+'</span>':'');
 el('bal').textContent=fmt(s.balance);el('bal2').textContent='$'+fmt(s.balance);
 el('eq').textContent='Equity $'+fmt(s.equity);
 var winPct=s.total?Math.round(s.wins/s.total*100):0;
 el('weekBal').textContent=signed(s.week);el('weekBal').className='v '+(s.week>=0?'green':'red');
 el('winBal').textContent=(winPct>0?'+':'')+winPct+'%';
 var gold=null;for(var i=0;i<s.prices.length;i++){if(s.prices[i].symbol==='XAUUSD')gold=s.prices[i];}
 if(!gold&&s.prices.length)gold=s.prices[0];
 if(gold&&gold.bid){el('goldPx').textContent='$'+fmtPx(gold.bid);el('goldSub').textContent='MT5 · Bid '+fmtPx(gold.bid)+' · Ask '+fmtPx(gold.ask);}
 if(s.running){chosen=s.cfg.strategy;}
 else if(s.strategyChosen){if(!chosen)chosen=s.cfg.strategy;}
 else{chosen=null;}
 el('cardVideo').className='strat'+(chosen==='video'?' on':'');
 el('cardEma').className='strat'+(chosen==='ema'?' on':'');
 el('cardVideo').firstElementChild.textContent=(chosen==='video'?'✓ ':'')+'استراتيجية الفيديو';
 el('cardEma').firstElementChild.textContent=(chosen==='ema'?'✓ ':'')+'الاستراتيجية القديمة';
 var sb=el('startBtn');
 el('runPill').className='runpill'+(s.running?'':' off');
 el('runPillText').textContent=s.running?'الروبوت يعمل بنشاط':(s.connected?'متصل · الروبوت واقف':'غير متصل');
 el('runStatus').className='statuspill'+(s.running?'':' off');
 el('runStatus').textContent=s.running?'الروبوت يعمل الآن':'الروبوت واقف';
 if(s.running){sb.disabled=true;sb.firstChild.textContent='▶ الروبوت يعمل الآن';el('startSub').textContent='يعمل ويجني الأرباح';el('stopBtn').disabled=false;}
 else{sb.disabled=!chosen;sb.firstChild.textContent='▶ بدء تشغيل الروبوت';el('startSub').textContent=chosen?'يعمل ويجني الأرباح':'اختر الاستراتيجية أول';el('stopBtn').disabled=true;}
 if(s.error)msg(s.error,true);
 el('today').textContent=signed(s.today);el('today').className='v '+(s.today>=0?'green':'red');
 el('week').textContent=signed(s.week);el('week').className='v '+(s.week>=0?'green':'red');
 el('total').textContent=s.total;el('win').textContent=winPct+'%';
 el('posCount').textContent=s.positions.length;el('pendCount').textContent=s.pending.length;
 el('posHint').textContent='مراقبة حية لحظية ومباشرة'+(server?' عن خادم '+server:'');
 el('positions').innerHTML=s.positions.length?s.positions.map(function(p){var buy=p.type==='BUY';return '<div class="row"><div><div class="sym">'+esc(p.symbol)+' <span class="badge '+(buy?'buy':'sell')+'">'+esc(p.type)+'</span></div><div class="small">Lot '+esc(p.volume)+' · #'+esc(p.id)+'</div><div class="small">ستوب '+(p.sl?fmtPx(p.sl):'بدون')+'</div></div><div><div class="profit '+(p.profit>=0?'green':'red')+'">'+signed(p.profit)+'</div><div class="small" style="direction:ltr;text-align:left">'+fmtPx(p.open)+' → '+fmtPx(p.now)+'</div><button class="mini" data-id="'+esc(p.id)+'" onclick="closePos(this.dataset.id)">إغلاق</button></div></div>';}).join(''):'<p class="hint">ما فيه صفقات مفتوحة.</p>';
 el('pending').innerHTML=s.pending.length?s.pending.map(function(o){return '<div class="row"><div><div class="sym">'+esc(o.symbol)+' <span class="badge pend">'+esc(o.type)+'</span></div><div class="small">Lot '+esc(o.volume)+' · #'+esc(o.id)+'</div></div><div><div class="profit">'+fmtPx(o.price)+'</div><div class="small">ستوب '+(o.sl?fmtPx(o.sl):'بدون')+'</div></div></div>';}).join(''):'<p class="hint">ما فيه أوامر معلّقة.</p>';
 el('prices').innerHTML=s.prices.map(function(p){var sp=(p.bid&&p.ask)?(p.ask-p.bid):0;return '<div class="row"><div><div class="sym">'+esc(p.symbol)+'</div><div class="small">سبريد '+sp.toFixed(5)+(p.err?' · '+esc(p.err):'')+'</div></div><div class="profit" style="color:#2563eb">'+(p.bid?fmtPx(p.bid):'—')+'</div></div>';}).join('');
 var sel=el('manualSym'),cur=sel.value;
 sel.innerHTML=s.cfg.symbols.map(function(x){return '<option>'+esc(x)+'</option>';}).join('');
 if(cur&&s.cfg.symbols.indexOf(cur)>=0)sel.value=cur;
 if(!lotSet&&document.activeElement!==el('lot')){el('lot').value=s.cfg.lot;lotSet=true;}
 el('linkForm').hidden=!!s.linked;el('unlinkBtn').hidden=!s.linked;
 el('log').innerHTML=(s.log||[]).map(function(x){return '<div><time>'+new Date(x.t).toLocaleTimeString('ar')+'</time>'+esc(x.m)+'</div>';}).join('')||'<p class="hint">السجل فاضي.</p>';
}
async function choose(s){try{await call('/api/settings',{strategy:s});chosen=s;msg('اخترت '+(s==='video'?'استراتيجية الفيديو':'الاستراتيجية القديمة')+'. الحين اضغط بدء تشغيل الروبوت.');await load();}catch(e){msg(e.message,true);}}
async function startBot(){if(!chosen){msg('اختر الاستراتيجية أول',true);return;}try{await call('/api/start',{});msg('اشتغل البوت.');await load();}catch(e){msg(e.message,true);}}
async function stopBot(){try{await call('/api/stop',{});chosen=null;msg('وقف البوت. اختر الاستراتيجية من جديد قبل التشغيل.');await load();}catch(e){msg(e.message,true);}}
async function closePos(id){if(!confirm('تسكر هذي الصفقة؟'))return;try{await call('/api/close',{id:id});await load();}catch(e){msg(e.message,true);}}
async function closeAll(){if(!confirm('تسكر كل الصفقات؟'))return;try{await call('/api/closeall',{});await load();}catch(e){msg(e.message,true);}}
async function manual(type){var sym=el('manualSym').value;if(!confirm(type+' '+sym+'؟'))return;try{await call('/api/manual',{type:type,symbol:sym});await load();}catch(e){msg(e.message,true);}}
async function saveLot(){try{await call('/api/settings',{lot:+el('lot').value});msg('انحفظ اللوت.');await load();}catch(e){msg(e.message,true);}}
async function linkAcct(){try{await call('/api/link',{login:el('login').value,password:el('mpass').value,server:el('server').value});msg('انربط الحساب.');await load();}catch(e){msg(e.message,true);}}
async function unlinkAcct(){if(!confirm('تفصل الحساب؟'))return;try{await call('/api/unlink',{});chosen=null;await load();}catch(e){msg(e.message,true);}}
load();setInterval(load,3000);
</script></body></html>`;
http.createServer(async (req, res) => {
  const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      let givenPass = req.headers['x-pass'] || ''; try { givenPass = decodeURIComponent(givenPass); } catch { } if (!safeEq(String(givenPass).trim(), APP_PASS)) { await new Promise(s => setTimeout(s, 800)); return send(401, { error: 'كلمة المرور غلط، تأكد منها' }); }
      let b = {}; if (req.method === 'POST') { let t = ''; for await (const ch of req) { t += ch; if (t.length > 1e5) break; } try { b = JSON.parse(t || '{}'); } catch { } }
      const a = u.pathname.slice(5);
      try {
        if (a === 'status') return send(200, status());
        if (a === 'link') { await link(b); return send(200, { ok: 1 }); }
        if (a === 'unlink') { await unlink(); return send(200, { ok: 1 }); }
        if (!S.acct) return send(400, { error: 'اربط حسابك أول' });
        if (a === 'start') { if (!R.strategyChosen) return send(400, { error: 'اختر الاستراتيجية أول قبل تشغيل البوت' }); S.running = true; save(); log('▶ تشغيل الروبوت'); return send(200, { ok: 1 }); }
        if (a === 'stop') { S.running = false; R.strategyChosen = false; save(); log('■ إيقاف الروبوت'); return send(200, { ok: 1 }); }
        if (a === 'settings') {
          if ('strategy' in b) { if (!['video', 'ema'].includes(b.strategy)) return send(400, { error: 'استراتيجية غير صحيحة' }); const prev = S.cfg.strategy; S.cfg.strategy = b.strategy; S.running = false; R.strategyChosen = true; log('الاستراتيجية: ' + (b.strategy === 'video' ? 'استراتيجية الفيديو' : 'الاستراتيجية القديمة') + ' - وقف الروبوت، شغّله من الواجهة'); if (prev !== b.strategy) { try { const oo = await fetchOrders(); for (const o of oo) await cancelOrder(o.id); } catch { } } }
          if ('symbols' in b) { const l = [...new Set(String(b.symbols).split(/[,\s،]+/).map(x => x.trim()).filter(Boolean))]; if (!l.length || l.length > 10 || l.some(x => !/^[A-Za-z0-9._#-]{2,20}$/.test(x))) return send(400, { error: 'أسماء الرموز غير صحيحة (حد أقصى 10، افصل بفاصلة)' }); S.cfg.symbols = l; R.resolved = {}; }
          for (const k in NUM) if (k in b) { const v = +b[k]; if (!(v >= NUM[k][0] && v <= NUM[k][1])) return send(400, { error: 'قيمة غير صحيحة: ' + k }); S.cfg[k] = v; } save(); return send(200, { ok: 1 }); }
        if (a === 'manual') { if (!['BUY', 'SELL'].includes(b.type) || !S.cfg.symbols.includes(b.symbol)) return send(400, { error: 'نوع أو رمز غير صحيح' }); await order(b.type, b.symbol); return send(200, { ok: 1 }); }
        if (a === 'close') { await closePos(b.id); return send(200, { ok: 1 }); }
        if (a === 'closeall') { await closeAll(); return send(200, { ok: 1 }); }
      } catch (e) { return send(400, { error: e.message }); }
      return send(404, { error: 'not found' });
    }
    if (u.pathname === '/' || u.pathname === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(APP_PAGE); }
    if (u.pathname === '/strategy.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(STRATEGY_PAGE); }
    let f = u.pathname === '/old.html' ? '/index.html' : u.pathname; f = path.normalize(f).replace(/^(\.\.[\/\\])+/, '');
    const fp = path.join(__dirname, 'public', f);
    if (!fp.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
    fs.readFile(fp, (e, d) => { if (e) { res.writeHead(404); return res.end('not found'); } let out = d; if (f === '/index.html') { const html = d.toString('utf8'); if (!html.includes('/strategy.html')) out = html.replace('</body>', '<a href="/strategy.html" style="position:fixed;bottom:96px;right:16px;z-index:9999;background:#0e5c3a;color:#fff;padding:12px 18px;border-radius:999px;font-family:system-ui;font-size:16px;text-decoration:none;box-shadow:0 4px 16px rgba(0,0,0,.35)">اختيار الاستراتيجية</a></body>'); } res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' }); res.end(out); });
  } catch (e) { send(500, { error: e.message }); }
}).listen(PORT, () => console.log('Gold bot server on :' + PORT));
