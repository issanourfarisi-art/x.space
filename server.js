// روبوت الذهب - سيرفر التداول (بدون أي مكتبات خارجية، يحتاج Node 18 أو أحدث)
// يربط حساب MT5 عبر خدمة MetaApi السحابية، ويشغّل الاستراتيجية 24 ساعة
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.METAAPI_TOKEN || '';
const APP_PASS = process.env.APP_PASSWORD || '';
const PROV = process.env.PROVISION_URL || 'https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai';
const clientUrl = r => process.env.CLIENT_URL || `https://mt-client-api-v1.${r || 'new-york'}.agiliumtrade.ai`;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const STEP_MS = +process.env.STEP_MS || 2000;

if (!APP_PASS || APP_PASS.length < 6) { console.error('لازم تحط APP_PASSWORD (6 حروف أو أكثر) - هذا قفل التطبيق لأنه يتحكم بأموالك'); process.exit(1); }

// ---------- الإعدادات والحالة ----------
const DEF = { symbols: ['XAUUSD', 'EURUSD', 'BTCUSD'], lot: 0.01, tpPct: 0.03, slPct: 0.06, maxTrades: 5, maxPerSymbol: 1, maxSpreadPct: 0.02, dailyLoss: 10, cooldown: 30, fast: 5, slow: 13, barSec: 10, minGapPct: 0.002 };
let S = load();
function load() { try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return { acct: null, running: false, cfg: { ...DEF }, day: null, week: null, stats: { total: 0, wins: 0 } }; } }
function save() { try { fs.writeFileSync(DATA, JSON.stringify(S)); } catch (e) { console.error('save', e.message); } }
S.cfg = { ...DEF, ...S.cfg };
// استرجاع الحساب بعد إعادة تشغيل السيرفر (للخطط المجانية اللي ما فيها تخزين)
if (!S.acct && process.env.ACCOUNT_ID) S.acct = { id: process.env.ACCOUNT_ID, region: process.env.REGION || 'new-york', login: process.env.ACCOUNT_LOGIN || '', server: process.env.ACCOUNT_SERVER || '' };

const R = { connected: false, error: '', balance: 0, equity: 0, px: {}, symErr: {}, positions: [], log: [], closes: {}, lastBar: 0, lastTrade: {}, seen: {} };
const log = m => { R.log.unshift({ t: Date.now(), m }); R.log.length = Math.min(R.log.length, 40); console.log(new Date().toISOString(), m); };

// ---------- الاتصال بـ MetaApi ----------
async function mt(method, url, body, extra = {}) {
  const r = await fetch(url, { method, signal: AbortSignal.timeout(15000), headers: { 'auth-token': TOKEN, 'content-type': 'application/json', accept: 'application/json', ...extra }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text(); let j = {}; try { j = txt ? JSON.parse(txt) : {}; } catch { j = { message: txt }; }
  if (r.status >= 400) throw new Error(j.message || j.error || ('HTTP ' + r.status));
  j._status = r.status; j._retry = +r.headers.get('retry-after') || 0; return j;
}
const base = () => `${clientUrl(S.acct.region)}/users/current/accounts/${S.acct.id}`;

async function link(b) {
  if (!TOKEN) throw new Error('السيرفر ما فيه METAAPI_TOKEN');
  const login = String(b.login || '').trim(), password = String(b.password || ''), server = String(b.server || '').trim();
  if (!/^\d{4,12}$/.test(login) || !password || !server) throw new Error('عبّي رقم الحساب والباسورد واسم السيرفر');
  if (S.acct) await unlink();
  const tx = crypto.randomBytes(16).toString('hex');
  const body = { name: 'GoldBot-' + login, type: 'cloud-g2', login, password, server, platform: 'mt5', magic: 777, reliability: 'regular' };
  let r;
  for (let i = 0; i < 6; i++) { r = await mt('POST', PROV + '/users/current/accounts', body, { 'transaction-id': tx }); if (r._status !== 202) break; await new Promise(s => setTimeout(s, (r._retry || 3) * 1000)); }
  if (!r.id) throw new Error('ما انربط الحساب، جرب مرة ثانية');
  let region = process.env.REGION || 'new-york';
  try { const a = await mt('GET', `${PROV}/users/current/accounts/${r.id}`); if (a.region) region = a.region; } catch { }
  S.acct = { id: r.id, region, login, server }; S.running = false; S.day = null; S.week = null; S.stats = { total: 0, wins: 0 }; R.closes = {}; R.seen = {};
  save(); log('تم ربط الحساب ' + login);
}
async function unlink() {
  if (!S.acct) return;
  try { await mt('DELETE', `${PROV}/users/current/accounts/${S.acct.id}`); } catch (e) { log('تنبيه عند الفصل: ' + e.message); }
  S.acct = null; S.running = false; R.connected = false; R.positions = []; save();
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
  const px = type === 'BUY' ? q.ask : q.bid, d = type === 'BUY' ? 1 : -1;
  const dg = px > 500 ? 2 : px > 20 ? 3 : 5, tp = px * c.tpPct / 100, sl = px * c.slPct / 100;
  const r = await mt('POST', base() + '/trade', { actionType: 'ORDER_TYPE_' + type, symbol: sym, volume: c.lot, stopLoss: +(px - d * sl).toFixed(dg), takeProfit: +(px + d * tp).toFixed(dg) });
  if (r.stringCode && r.stringCode !== 'TRADE_RETCODE_DONE' && r.stringCode !== 'ERR_NO_ERROR') throw new Error(r.message || r.stringCode);
  R.lastTrade[sym] = Date.now(); log(`فُتحت صفقة ${type} ${sym} لوت ${c.lot}`);
}
async function closePos(id) { await mt('POST', base() + '/trade', { actionType: 'POSITION_CLOSE_ID', positionId: String(id) }); log('إغلاق صفقة ' + id); }

async function trade(info, pos) {
  const c = S.cfg;
  if (info.equity - S.day.bal <= -c.dailyLoss) { S.running = false; save(); log(`⛔ وصلت حد الخسارة اليومي (${c.dailyLoss}$) - توقف الروبوت`); return; }
  for (const sym of c.symbols) {
    const q = R.px[sym]; if (!q) continue;
    if (pos.length >= c.maxTrades) return;
    if (pos.filter(p => p.symbol === sym).length >= c.maxPerSymbol) continue;
    if ((q.ask - q.bid) > q.bid * c.maxSpreadPct / 100) continue;
    if (Date.now() - (R.lastTrade[sym] || 0) < c.cooldown * 1000) continue;
    const sg = signal(sym);
    if (sg) { try { await order(sg, sym); pos.push({ symbol: sym }); } catch (e) { R.lastTrade[sym] = Date.now(); log(`تعذر فتح ${sym}: ${e.message}`); } }
  }
}
let busy = false;
async function step() {
  if (!S.acct || busy) return; busy = true;
  try {
    const b = base(), c = S.cfg;
    const [info, pos] = await Promise.all([mt('GET', b + '/account-information'), mt('GET', b + '/positions')]);
    R.connected = true; R.error = '';
    R.balance = info.balance; R.equity = info.equity;
    rollover(info.balance); trackClosed(pos); R.positions = pos;
    const newBar = Date.now() - R.lastBar >= c.barSec * 1000;
    await Promise.all(c.symbols.map(async sym => {
      try {
        const pr = await mt('GET', `${b}/symbols/${sym}/current-price`);
        R.px[sym] = { bid: pr.bid, ask: pr.ask }; delete R.symErr[sym];
        if (newBar) { const a = (R.closes[sym] = R.closes[sym] || []); a.push((pr.bid + pr.ask) / 2); if (a.length > 200) a.shift(); }
      } catch (e) { R.symErr[sym] = e.message; delete R.px[sym]; }
    }));
    if (newBar) R.lastBar = Date.now();
    if (S.running) await trade(info, pos);
  } catch (e) { R.connected = false; R.error = e.message; } finally { busy = false; }
}
setInterval(step, STEP_MS);

// ---------- واجهة التطبيق ----------
function status() {
  const p = R.positions;
  return {
    linked: !!S.acct, acct: S.acct && { login: S.acct.login, server: S.acct.server, id: S.acct.id, region: S.acct.region }, connected: R.connected, error: R.error, running: S.running,
    balance: R.balance, equity: R.equity, prices: S.cfg.symbols.map(sy => ({ symbol: sy, bid: R.px[sy] && R.px[sy].bid, ask: R.px[sy] && R.px[sy].ask, err: R.symErr[sy] || '' })), cfg: S.cfg,
    today: S.day ? R.balance - S.day.bal : 0, week: S.week ? R.balance - S.week.bal : 0,
    total: S.stats.total, wins: S.stats.wins,
    positions: p.map(x => ({ id: x.id, type: String(x.type).replace('POSITION_TYPE_', ''), symbol: x.symbol, volume: x.volume, open: x.openPrice, now: x.currentPrice, profit: x.profit })),
    log: R.log
  };
}
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
const NUM = { lot: [0.01, 10], tpPct: [0.005, 5], slPct: [0.005, 10], maxTrades: [1, 30], maxPerSymbol: [1, 10], maxSpreadPct: [0.001, 2], dailyLoss: [1, 100000], cooldown: [1, 3600] };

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
          if ('symbols' in b) { const l = [...new Set(String(b.symbols).split(/[,\s،]+/).map(x => x.trim()).filter(Boolean))]; if (!l.length || l.length > 10 || l.some(x => !/^[A-Za-z0-9._#-]{2,20}$/.test(x))) return send(400, { error: 'أسماء الرموز غير صحيحة (حد أقصى 10، افصل بفاصلة)' }); S.cfg.symbols = l; }
          for (const k in NUM) if (k in b) { const v = +b[k]; if (!(v >= NUM[k][0] && v <= NUM[k][1])) return send(400, { error: 'قيمة غير صحيحة: ' + k }); S.cfg[k] = v; } save(); return send(200, { ok: 1 }); }
        if (a === 'manual') { if (!['BUY', 'SELL'].includes(b.type) || !S.cfg.symbols.includes(b.symbol)) return send(400, { error: 'نوع أو رمز غير صحيح' }); await order(b.type, b.symbol); return send(200, { ok: 1 }); }
        if (a === 'close') { await closePos(b.id); return send(200, { ok: 1 }); }
        if (a === 'closeall') { for (const p of R.positions) await closePos(p.id); return send(200, { ok: 1 }); }
      } catch (e) { return send(400, { error: e.message }); }
      return send(404, { error: 'not found' });
    }
    let f = u.pathname === '/' ? '/index.html' : u.pathname; f = path.normalize(f).replace(/^(\.\.[\/\\])+/, '');
    const fp = path.join(__dirname, 'public', f);
    if (!fp.startsWith(path.join(__dirname, 'public'))) { res.writeHead(403); return res.end(); }
    fs.readFile(fp, (e, d) => { if (e) { res.writeHead(404); return res.end('not found'); } res.writeHead(200, { 'content-type': MIME[path.extname(fp)] || 'application/octet-stream' }); res.end(d); });
  } catch (e) { send(500, { error: e.message }); }
}).listen(PORT, () => console.log('Gold bot server on :' + PORT));
