// روبوت الذهب - سيرفر التداول (بدون أي مكتبات خارجية، يحتاج Node 18 أو أحدث)
// يربط حساب MT5 عبر خدمة TradeSteady، ويشغّل الاستراتيجية 24 ساعة
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const APP_PASS = process.env.APP_PASSWORD || '';
const TS_KEY = process.env.TS_API_KEY || '';
const TS_BASE_RAW = String(process.env.TS_BASE_URL || '').trim().replace(/\/+$/, '');
const TS_BASE = TS_BASE_RAW && !/^https?:\/\//i.test(TS_BASE_RAW) ? 'https://' + TS_BASE_RAW : TS_BASE_RAW;
const TS_ACCT = String(process.env.TS_ACCOUNT_ID || '').trim();
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const STEP_MS = Math.max(2000, +process.env.STEP_MS || 3000);

if (!APP_PASS || APP_PASS.length < 6) { console.error('لازم تحط APP_PASSWORD (6 حروف أو أكثر) - هذا قفل التطبيق لأنه يتحكم بأموالك'); process.exit(1); }

// ---------- الإعدادات والحالة ----------
const DEF = { symbols: ['XAUUSD', 'EURUSD', 'BTCUSD'], lot: 0.01, tpPct: 0.03, slPct: 0.06, maxTrades: 5, maxPerSymbol: 1, maxSpreadPct: 0.02, dailyLoss: 10, cooldown: 30, fast: 5, slow: 13, barSec: 10, minGapPct: 0.002, strategy: 'video', pendingDist: 0.60, initSL: 1.00, trailStart: 0.60, trailDist: 0.20 };
let S = load();
function load() { try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return { acct: null, running: false, cfg: { ...DEF }, day: null, week: null, stats: { total: 0, wins: 0 } }; } }
function save() { try { fs.writeFileSync(DATA, JSON.stringify(S)); } catch (e) { console.error('save', e.message); } }
S.cfg = { ...DEF, ...S.cfg };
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

const R = { connected: false, error: '', balance: 0, equity: 0, px: {}, symErr: {}, positions: [], orders: [], trailSL: {}, videoRetryAt: 0, log: [], closes: {}, lastBar: 0, lastTrade: {}, seen: {}, resolved: {}, bookRead: false, readyTrade: false, token: null, savedCred: false, fatal: false, nextConnectAt: 0, nextStepAt: 0 };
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
// زوج أوامر معلقة حول السعر، أول ما يتفعل واحد يلغى الثاني، صفقة وحدة بدون تعزيز،
// ستوب أولي ثابت، وبعد ما يمشي الربح مسافة معينة الستوب يلحق السعر ويأمّن الربح،
// وبعد الإغلاق ينحط زوج جديد مباشرة. الأرقام مقاسة من الفيديو وقابلة للتعديل من الإعدادات.
const symMatch = (s, sym) => s === sym || s === R.resolved[sym] || String(s || '').startsWith(sym);
const ordSide = o => (o.operation === 4 || o.type === '4' || (o.type.includes('BUY') && o.type.includes('STOP'))) ? 'BUY_STOP'
  : (o.operation === 5 || o.type === '5' || (o.type.includes('SELL') && o.type.includes('STOP'))) ? 'SELL_STOP' : null;
async function fetchOrders() {
  const r = await api('GET', '/orders', { timeout: 20000 });
  const arr = r.orders || r.pending || r.data || [];
  R.orders = arr.map(x => ({ id: x.ticket ?? x.id, type: String(x.type || x.side || x.operation || '').toUpperCase(), operation: x.operation, symbol: x.symbol, volume: x.lots ?? x.volume, price: +(x.price ?? x.open_price ?? x.price_open ?? 0), sl: +(x.sl || 0), tp: +(x.tp || 0) }));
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
  log(`انحط ${side} ${sym} عند ${price.toFixed(dg)} ستوب ${sl.toFixed(dg)} لوت ${S.cfg.lot}`);
}
async function trailPosition(p, q) {
  const c = S.cfg, isBuy = p.type.includes('BUY');
  const cur = isBuy ? q.bid : q.ask;
  const move = isBuy ? cur - p.openPrice : p.openPrice - cur;
  if (move < c.trailStart) return; // الربح ما وصل مسافة التأمين بعد، الستوب ثابت
  const desired = isBuy ? cur - c.trailDist : cur + c.trailDist;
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
  const myOrd = orders.filter(o => symMatch(o.symbol, sym) && ordSide(o));
  if (myPos.length) {
    // تفعل واحد: الثاني يلغى على طول، وبعدها نلاحق الستوب بس. ما فيه تعزيز.
    for (const o of myOrd) { try { await cancelOrder(o.id); } catch (e) { log('تعذر إلغاء الأمر العكسي: ' + e.message); } }
    for (const p of myPos) await trailPosition(p, q);
    return;
  }
  R.trailSL = {};
  const buys = myOrd.filter(o => ordSide(o) === 'BUY_STOP'), sells = myOrd.filter(o => ordSide(o) === 'SELL_STOP');
  if (buys.length && sells.length) {
    for (const o of [...buys.slice(1), ...sells.slice(1)]) { try { await cancelOrder(o.id); } catch { } }
    return; // الزوج موجود وننتظر التفعيل
  }
  if (myOrd.length) {
    // أمر واحد بس بدون صفقة: نلغيه ونحط زوج جديد متناسق حول السعر
    for (const o of myOrd) { try { await cancelOrder(o.id); } catch (e) { log('تعذر إلغاء الأمر الوحيد: ' + e.message); } }
    return;
  }
  if (Date.now() < R.videoRetryAt) return;
  const buyPx = q.ask + c.pendingDist, sellPx = q.bid - c.pendingDist;
  let placedBuy = false;
  try {
    await placePending('BUY_STOP', sym, buyPx, buyPx - c.initSL); placedBuy = true;
    await placePending('SELL_STOP', sym, sellPx, sellPx + c.initSL);
  } catch (e) {
    R.videoRetryAt = Date.now() + 10000;
    log('تعذر وضع زوج الأوامر: ' + e.message);
    if (placedBuy) { try { const oo = await fetchOrders(); for (const o of oo.filter(o => symMatch(o.symbol, sym) && ordSide(o))) await cancelOrder(o.id); } catch { } }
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
    const pos = (posRes.positions || []).map(x => ({ id: x.ticket, type: String(x.side || x.type || '').toUpperCase(), symbol: x.symbol, volume: x.lots, openPrice: x.open_price, currentPrice: x.price_current, profit: x.profit || 0, sl: +(x.sl || 0), tp: +(x.tp || 0) }));
    R.bookRead = posRes.book_read === true;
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
    linked: !!S.acct, acct: S.acct && { login: S.acct.login, server: S.acct.server, id: S.acct.id, region: S.acct.region }, connected: R.connected, error: R.error, running: S.running,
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
<h2>اختيار الاستراتيجية</h2>
<input id="pass" type="password" placeholder="كلمة مرور التطبيق">
<button id="bv" onclick="setS('video')">استراتيجية الفيديو<br><small>أمرين معلقين حول السعر</small></button>
<button id="be" onclick="setS('ema')">الاستراتيجية القديمة</button>
<p id="msg"></p>
<p class="n">أرقام استراتيجية الفيديو المقاسة:<br>مسافة كل أمر عن السعر: 0.60<br>الستوب الأولي: 1.00<br>بداية تأمين الربح بعد حركة: 0.60<br>مسافة الستوب ورا السعر: 0.20<br>بدون هدف ربح، وبدون تعزيز</p>
<script>
const pass=document.getElementById('pass');pass.value=localStorage.getItem('goldbot_pass')||'';
async function call(path,body){const r=await fetch(path,{method:body?'POST':'GET',headers:{'x-pass':pass.value,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});if(!r.ok)throw new Error('كلمة المرور غلط أو السيرفر ما رد');return r.json();}
async function load(){try{const s=await call('/api/status');document.getElementById('bv').className=s.cfg.strategy==='video'?'on':'';document.getElementById('be').className=s.cfg.strategy==='ema'?'on':'';document.getElementById('msg').textContent='الشغالة الحين: '+(s.cfg.strategy==='video'?'استراتيجية الفيديو':'الاستراتيجية القديمة');}catch(e){document.getElementById('msg').textContent=e.message;}}
async function setS(s){localStorage.setItem('goldbot_pass',pass.value);try{await call('/api/settings',{strategy:s});await load();}catch(e){document.getElementById('msg').textContent=e.message;}}
pass.onchange=load;load();
</script></body></html>`;

// اختيار الاستراتيجية داخل الشاشة الرئيسية، قبل أزرار التشغيل
const HOME_STRATEGY = `<script>
(function(){
  if (window.__strategyPanel) return; window.__strategyPanel = 1;
  function savedPass(){
    var p = localStorage.getItem('goldbot_pass') || '';
    if (p) return p;
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i) || '';
      if (/pass/i.test(k)) { p = localStorage.getItem(k) || ''; if (p) return p; }
    }
    return '';
  }
  async function call(path, body){
    var input = document.getElementById('sp-pass');
    var p = (input && input.value) || savedPass();
    var r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'x-pass': p, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) throw new Error('bad pass');
    if (p) localStorage.setItem('goldbot_pass', p);
    return r.json();
  }
  function paint(s){
    var bv = document.getElementById('sp-video'), be = document.getElementById('sp-ema'), msg = document.getElementById('sp-msg');
    if (!bv || !be || !msg) return;
    bv.style.background = s === 'video' ? '#0e5c3a' : '#eef3f8';
    bv.style.color = s === 'video' ? '#fff' : '#16202b';
    be.style.background = s === 'ema' ? '#16202b' : '#eef3f8';
    be.style.color = s === 'ema' ? '#fff' : '#16202b';
    msg.textContent = 'الشغالة الحين: ' + (s === 'video' ? 'استراتيجية الفيديو' : 'الاستراتيجية القديمة');
  }
  async function load(){
    var input = document.getElementById('sp-pass'), msg = document.getElementById('sp-msg');
    try { var s = await call('/api/status'); if (input) input.style.display = 'none'; paint(s.cfg.strategy); }
    catch(e) { if (input) input.style.display = 'block'; if (msg) msg.textContent = 'ادخل كلمة مرور التطبيق هنا مرة وحدة'; }
  }
  async function setS(s){
    var msg = document.getElementById('sp-msg');
    try { await call('/api/settings', { strategy: s }); paint(s); }
    catch(e) { if (msg) msg.textContent = 'ما انحفظ الاختيار، تأكد من كلمة المرور'; load(); }
  }
  window.__setStrategy = setS; window.__loadStrategy = load;
  function make(){
    if (document.getElementById('strategy-panel')) return true;
    var els = Array.prototype.slice.call(document.querySelectorAll('button,div,section,h1,h2,h3'));
    var head = els.filter(function(e){ return e.textContent && e.textContent.indexOf('مربع تشغيل الروبوت') > -1 && e.textContent.trim().length < 40; })[0];
    var start = els.filter(function(e){ return e.tagName === 'BUTTON' && e.textContent.indexOf('بدء تشغيل') > -1; })[0];
    var target = head || start;
    if (!target) return false;
    var card = target;
    while (card.parentElement && !(card.textContent.indexOf('بدء تشغيل') > -1 && card.textContent.indexOf('إيقاف الروبوت') > -1 && card.getBoundingClientRect().width > window.innerWidth * 0.7)) card = card.parentElement;
    if (!card.parentElement) return false;
    var panel = document.createElement('div');
    panel.id = 'strategy-panel'; panel.dir = 'rtl';
    panel.style.cssText = 'background:#fff;border-radius:24px;padding:18px;margin:16px;box-shadow:0 4px 18px rgba(0,0,0,.06);font-family:system-ui;text-align:right';
    panel.innerHTML = '<div style="font-size:20px;font-weight:800;color:#16202b;margin-bottom:12px">اختر الاستراتيجية قبل التشغيل</div>'
      + '<input id="sp-pass" type="password" placeholder="كلمة مرور التطبيق" onchange="__loadStrategy()" style="display:none;width:100%;box-sizing:border-box;padding:13px;margin-bottom:12px;font-size:16px;border-radius:12px;border:1px solid #ccd6e0">'
      + '<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">'
      + '<button id="sp-video" onclick="__setStrategy(\'video\')" style="padding:16px 8px;font-size:17px;font-weight:700;border:0;border-radius:16px;background:#eef3f8;color:#16202b">استراتيجية الفيديو</button>'
      + '<button id="sp-ema" onclick="__setStrategy(\'ema\')" style="padding:16px 8px;font-size:17px;font-weight:700;border:0;border-radius:16px;background:#eef3f8;color:#16202b">الاستراتيجية القديمة</button>'
      + '</div><div id="sp-msg" style="margin-top:12px;color:#5b6b7c;font-size:15px">جاري تحميل الاختيار...</div>';
    card.parentElement.insertBefore(panel, card);
    load();
    return true;
  }
  make();
  setInterval(make, 1000);
})();
</script>`;

http.createServer(async (req, res) => {
  const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/api/')) {
      if (!safeEq(req.headers['x-pass'] || '', APP_PASS)) { await new Promise(s => setTimeout(s, 800)); return send(401, { error: 'bad pass' }); }
      let b = {}; if (req.method === 'POST') { let t = ''; for await (const ch of req) { t += ch; if (t.length > 1e5) break; } try { b = JSON.parse(t || '{}'); } catch { } }
      const a = u.pathname.slice(5);
      try {
        if (a === 'status') return send(200, status());
        if (a === 'link') { await link(b); return send(200, { ok: 1 }); }
        if (a === 'unlink') { await unlink(); return send(200, { ok: 1 }); }
        if (!S.acct) return send(400, { error: 'اربط حسابك أول' });
        if (a === 'start') { S.running = true; save(); log('▶ تشغيل الروبوت'); return send(200, { ok: 1 }); }
        if (a === 'stop') { S.running = false; save(); log('■ إيقاف الروبوت'); return send(200, { ok: 1 }); }
        if (a === 'settings') {
          if ('strategy' in b) { if (!['video', 'ema'].includes(b.strategy)) return send(400, { error: 'استراتيجية غير صحيحة' }); const prev = S.cfg.strategy; S.cfg.strategy = b.strategy; log('الاستراتيجية: ' + (b.strategy === 'video' ? 'استراتيجية الفيديو' : 'الاستراتيجية القديمة')); if (prev === 'video' && b.strategy !== 'video') { try { const oo = await fetchOrders(); for (const o of oo.filter(o => ordSide(o))) await cancelOrder(o.id); } catch { } } }
          if ('symbols' in b) { const l = [...new Set(String(b.symbols).split(/[,\s،]+/).map(x => x.trim()).filter(Boolean))]; if (!l.length || l.length > 10 || l.some(x => !/^[A-Za-z0-9._#-]{2,20}$/.test(x))) return send(400, { error: 'أسماء الرموز غير صحيحة (حد أقصى 10، افصل بفاصلة)' }); S.cfg.symbols = l; R.resolved = {}; }
          for (const k in NUM) if (k in b) { const v = +b[k]; if (!(v >= NUM[k][0] && v <= NUM[k][1])) return send(400, { error: 'قيمة غير صحيحة: ' + k }); S.cfg[k] = v; } save(); return send(200, { ok: 1 }); }
        if (a === 'manual') { if (!['BUY', 'SELL'].includes(b.type) || !S.cfg.symbols.includes(b.symbol)) return send(400, { error: 'نوع أو رمز غير صحيح' }); await order(b.type, b.symbol); return send(200, { ok: 1 }); }
        if (a === 'close') { await closePos(b.id); return send(200, { ok: 1 }); }
        if (a === 'closeall') { await closeAll(); return send(200, { ok: 1 }); }
      } catch (e) { return send(400, { error: e.message }); }
      return send(404, { error: 'not found' });
    }
    if (u.pathname === '/strategy.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(STRATEGY_PAGE); }
    let f = u.pathname === '/' ? '/index.html' : u.pathname; f = path.normalize(f).replace(/^(\.\.[\/\\])+/, '');
    const fp = path.join(__dirname, 'public', f);
    if (!fp.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
    fs.readFile(fp, (e, d) => { if (e) { res.writeHead(404); return res.end('not found'); } let body = d; const headers = { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' }; if (f === '/index.html') { headers['cache-control'] = 'no-store'; const html = d.toString('utf8'); body = html.includes('strategy-panel') ? html : (html.includes('</body>') ? html.replace('</body>', HOME_STRATEGY + '</body>') : html + HOME_STRATEGY); } res.writeHead(200, headers); res.end(body); });
  } catch (e) { send(500, { error: e.message }); }
}).listen(PORT, () => console.log('Gold bot server on :' + PORT));
