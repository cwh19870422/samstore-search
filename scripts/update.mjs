// 山姆百貨 samstore.com.tw 商品清單自動更新程式
// ------------------------------------------------------------
// 由 GitHub Actions 每天跑一次（見 .github/workflows/update.yml），產生
// products.json 給官網搜尋框的「自動完成」使用，讓建議可以在訪客瀏覽器
// 裡直接比對、秒出，不用每打一個字都等官網伺服器。
//
// 做法：
//   1. 讀官網網站地圖 /sitemap.xml，拿到目前所有上架商品的網址代號（handle）
//   2. 新上架的商品：逐一打 /products/{handle}.json 取得商品名稱
//   3. 舊商品：每天輪流重新檢查一部分（最久沒檢查的先），抓到改名
//   4. 網站地圖裡已經沒有的商品（下架）：從清單移除
//   5. 順便記下每個商品的庫存和價格（newarrivals-state.json），跟上一次比較，
//      最近 7 天內「新上架、補貨（0 → 有貨）、隱藏後重新上架、價格變動」的
//      商品，寫成 newarrivals.json 給官網「本週新品」頁使用；
//      不到 48 個時，先用 30 天內的變化補，再用最近上架的商品（編號越大越新）補滿到 48 個；
//      最多 48 個（超過時，日期新的、新上架的優先）
//
// 慢速：Cyberbiz 每秒請求太多次會回 429 並暫時擋掉，所以每次請求之間
// 至少間隔 SAM_DELAY_MS 毫秒，遇到 429 就等 60 秒再試。
//
// 防呆：網站地圖抓不到、或商品數量突然少了一半以上（多半是官網暫時出
// 問題），這次就不覆蓋舊清單，直接結束，避免把清單洗成空的。

import fs from 'node:fs/promises';

const BASE = process.env.SAM_BASE || 'https://www.samstore.com.tw';
const DELAY_MS = Number(process.env.SAM_DELAY_MS || 700);       // 每次請求間隔
const RECHECK = Number(process.env.SAM_RECHECK || 300);         // 每天重新檢查幾個舊商品
const MAX_MINUTES = Number(process.env.SAM_MAX_MINUTES || 60);  // 單次最多跑幾分鐘，剩下的明天繼續
const RETRY_WAIT_MS = Number(process.env.SAM_RETRY_WAIT_MS || 60000);
const OUT = process.env.SAM_OUT || 'products.json';
const META = process.env.SAM_META || 'meta.json';
const NEW_STATE = process.env.SAM_NEW_STATE || 'newarrivals-state.json';
const NEW_OUT = process.env.SAM_NEW_OUT || 'newarrivals.json';
const NEW_DAYS = Number(process.env.SAM_NEW_DAYS || 7);   // 本週新品看最近幾天的變化
const NEW_KEEP = Number(process.env.SAM_NEW_KEEP || 30);  // 不夠時，往前補到幾天內的變化
const NEW_MIN = Number(process.env.SAM_NEW_MIN || 48);    // 本週新品至少顯示幾個，不夠就用 30 天內的變化、再用最近上架的商品補滿（跟最多一樣 = 每天固定 48 個）
const NEW_MAX = Number(process.env.SAM_NEW_MAX || 48);    // 本週新品最多顯示幾個
const UA = 'samstore-search-updater (+https://github.com/cwh19870422/samstore-search)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = new Date().toISOString().slice(0, 10);
const startedAt = Date.now();

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

// 打一次請求；429 就等一下再試，最多 5 次
async function get(path) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    let res;
    try {
      res = await fetch(BASE + path, { headers: { 'User-Agent': UA, 'Accept': 'application/json, text/xml, */*' } });
    } catch (e) {
      if (attempt === 5) throw e;
      await sleep(5000 * attempt);
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      console.log(`  ${res.status}，等 ${RETRY_WAIT_MS / 1000} 秒再試（第 ${attempt} 次）`);
      if (attempt === 5) return res;
      await sleep(RETRY_WAIT_MS);
      continue;
    }
    return res;
  }
}

function parseHandles(xml) {
  const out = [];
  const seen = new Set();
  const re = /<loc>\s*https?:\/\/[^<]*?\/products\/([^<\s]+)\s*<\/loc>/g;
  let m;
  while ((m = re.exec(xml))) {
    let h = m[1];
    try { h = decodeURIComponent(h); } catch { /* 保留原字串 */ }
    if (!seen.has(h)) { seen.add(h); out.push(h); }
  }
  return out;
}

// 從商品資料整理出「狀態」（有沒有貨、價格）和「卡片」（官網商品卡要顯示的內容）
function productInfo(j) {
  const vs = Array.isArray(j.variants) ? j.variants : [];
  const avail = vs.filter((v) => v.available);
  const pool = (avail.length ? avail : vs).map((v) => Number(v.price)).filter((n) => n > 0);
  // 有沒有貨：以庫存數量為準，所有款式加起來 1 個以上才算有貨
  // （後台允許超賣、數量 0 仍顯示可購買的，也算缺貨）
  const qty = vs.reduce((sum, v) => sum + (Number.isFinite(Number(v.inventory_quantity)) ? Math.max(0, Number(v.inventory_quantity)) : (v.available ? 1 : 0)), 0);
  const a = j.available && avail.length && qty > 0 && !j.hide_price ? 1 : 0;
  // 每個款式分開記：目前有貨（數量 1 以上）的款式 id
  const inStock = vs.filter((v) => (Number.isFinite(Number(v.inventory_quantity)) ? Number(v.inventory_quantity) > 0 : v.available))
    .map((v) => v.id).filter((id) => id != null).sort((x, y) => x - y);
  const p = pool.length ? Math.min(...pool) : 0;
  const q = pool.length ? Math.max(...pool) : 0;
  const fi = j.featured_image || (j.photo_urls && j.photo_urls[0]) || {};
  const card = {
    id: j.id,
    t: String(j.title || '').trim(),
    s: String(j.slogan || '').trim().slice(0, 60),
    img: fi.large || fi.grande || fi.medium || fi.original || '',
    min: p,
    max: q,
  };
  // 價格變動用「所有款式」的價格比較，避免某個款式賣完、價格區間變了被誤判成變價
  const all = vs.map((v) => Number(v.price)).filter((n) => n > 0);
  const pa = all.length ? Math.min(...all) : 0;
  const qa = all.length ? Math.max(...all) : 0;
  return { a, p: pa, q: qa, v: a ? inStock : [], card };
}

function daysAgo(n) {
  const d = new Date(today + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

async function main() {
  const prev = await readJson(OUT, { items: [] });
  const ns = await readJson(NEW_STATE, { state: {}, events: {} });
  const prevState = ns.state || {};
  const events = ns.events || {};
  const baseline = Object.keys(prevState).length > 0;   // 第一次跑還沒有「上一次」可以比較
  const state = { ...prevState };
  let evNew = 0, evBack = 0, evRestock = 0, evPrice = 0;
  const cardsNow = new Map();   // 這次抓到的商品卡片（補滿本週新品用）
  const meta = await readJson(META, { checked: {} });
  const prevMap = new Map((prev.items || []).map(([t, h]) => [h, t]));
  const checked = meta.checked || {};

  // 1. 網站地圖
  const smRes = await get('/sitemap.xml');
  if (!smRes || !smRes.ok) {
    console.log(`網站地圖抓不到（${smRes && smRes.status}），這次不更新。`);
    process.exitCode = 1;
    return;
  }
  const handles = parseHandles(await smRes.text());
  console.log(`網站地圖：${handles.length} 個商品；舊清單：${prevMap.size} 個`);
  if (handles.length < 50 || (prevMap.size > 0 && handles.length < prevMap.size * 0.5)) {
    console.log('商品數量異常偏少，可能是官網暫時出問題，這次不覆蓋清單。');
    process.exitCode = 1;
    return;
  }

  // 2. 決定這次要抓哪些：新商品全部 + 最久沒檢查的舊商品 RECHECK 個
  const fresh = handles.filter((h) => !prevMap.has(h));
  const old = handles
    .filter((h) => prevMap.has(h))
    .sort((a, b) => String(checked[a] || '').localeCompare(String(checked[b] || '')))
    .slice(0, RECHECK);
  const todo = [...fresh, ...old];
  console.log(`這次要抓：新商品 ${fresh.length} 個、重新檢查 ${old.length} 個`);

  // 3. 逐一抓商品名稱
  const titles = new Map(prevMap);
  const gone = new Set();
  let done = 0, renamed = 0, failed = 0, stoppedEarly = false;
  for (const h of todo) {
    if (Date.now() - startedAt > MAX_MINUTES * 60000) { stoppedEarly = true; break; }
    const res = await get('/products/' + encodeURIComponent(h) + '.json');
    if (res && res.ok) {
      try {
        const j = await res.json();
        const t = String(j.title || '').trim();
        if (t) {
          if (prevMap.has(h) && prevMap.get(h) !== t) renamed++;
          titles.set(h, t);
          checked[h] = today;
          // 本週新品：跟上一次的狀態比較
          const info = productInfo(j);
          const old = prevState[h];
          let why = '';
          if (!old) { if (!prevMap.has(h)) why = 'new'; }   // 商品清單裡本來就沒有＝新上架
          else if (old.m) why = 'back';
          else if (old.a === 0 && info.a === 1) why = 'restock';   // 整個商品數量 0 → 1 以上（有貨 → 0 不算）
          else if (info.a === 1 && Array.isArray(old.v) && info.v.some((id) => !old.v.includes(id))) why = 'restock';   // 多規格：某個款式 0 → 1 以上
          else if (old.p !== info.p || old.q !== info.q) why = 'price';
          if (why) {
            events[h] = { d: today, why };
            if (why === 'new') evNew++; else if (why === 'back') evBack++; else if (why === 'restock') evRestock++; else evPrice++;
          }
          if (events[h]) events[h].card = info.card;
          cardsNow.set(h, { a: info.a, card: info.card });
          state[h] = { a: info.a, p: info.p, q: info.q, v: info.v };
        }
      } catch { failed++; }
    } else if (res && res.status === 404) {
      gone.add(h);
    } else {
      failed++;
    }
    done++;
    if (done % 100 === 0) console.log(`  已抓 ${done}/${todo.length}`);
    await sleep(DELAY_MS);
  }

  // 4. 依網站地圖順序組成新清單（地圖裡沒有的＝下架，自然被移除）
  const items = [];
  const inMap = new Set(handles);
  for (const h of handles) {
    if (gone.has(h)) continue;
    const t = titles.get(h);
    if (t) items.push([t, h]);
  }
  for (const h of Object.keys(checked)) if (!inMap.has(h) || gone.has(h)) delete checked[h];
  // 從官網消失的商品（隱藏或下架）：記下來，之後重新出現就算「重新上架」
  for (const h of Object.keys(state)) {
    if (!inMap.has(h) || gone.has(h)) {
      state[h] = { ...state[h], m: state[h].m || today };
      delete events[h];
    }
  }
  // 消失超過一年的就不記了
  for (const h of Object.keys(state)) if (state[h].m && state[h].m < daysAgo(365)) delete state[h];

  const removed = [...prevMap.keys()].filter((h) => !inMap.has(h) || gone.has(h)).length;
  console.log(`完成：清單 ${items.length} 個（新增 ${items.filter(([, h]) => !prevMap.has(h)).length}、改名 ${renamed}、下架 ${removed}、失敗 ${failed}）` +
    (stoppedEarly ? `；時間到先停，剩下 ${todo.length - done} 個明天繼續` : ''));

  if (items.length < 50) {
    console.log('清單太少，不覆蓋。');
    process.exitCode = 1;
    return;
  }

  const out = {
    v: 1,
    updated: new Date().toISOString(),
    count: items.length,
    items,
  };
  // 一個商品一行，檔案在 GitHub 上比較好看出每天改了什麼
  const body = '{"v":1,"updated":' + JSON.stringify(out.updated) + ',"count":' + out.count + ',"items":[\n' +
    items.map((it) => JSON.stringify(it)).join(',\n') + '\n]}\n';
  await fs.writeFile(OUT, body);
  await fs.writeFile(META, JSON.stringify({ checked }, null, 0) + '\n');

  // 本週新品
  const since = daysAgo(NEW_DAYS - 1);
  const RANK = { new: 0, back: 1, restock: 2, price: 3 };
  for (const h of Object.keys(events)) if (events[h].d < daysAgo(NEW_KEEP - 1)) delete events[h];
  const showable = (h, card) => card && card.t && card.img && card.min > 0 && state[h] && state[h].a === 1 && !state[h].m;
  const recent = Object.entries(events)
    .filter(([h, e]) => showable(h, e.card))
    // 日期新的排前面；同一天：新上架 → 重新上架 → 補貨 → 變價
    .sort((x, y) => y[1].d.localeCompare(x[1].d) || (RANK[x[1].why] ?? 9) - (RANK[y[1].why] ?? 9));
  // 1. 最近 7 天的新品、補貨、重新上架、變價（最多 NEW_MAX 個）
  const week = recent.filter(([, e]) => e.d >= since);
  const thisWeek = week.length;
  const arrivals = week.slice(0, NEW_MAX).map(([h, e]) => ({ h, ...e.card }));
  const used = new Set(arrivals.map((x) => x.h));
  // 2. 不到 NEW_MIN 個：用 8～30 天前的變化補
  for (const [h, e] of recent) {
    if (arrivals.length >= NEW_MIN) break;
    if (!used.has(h)) { arrivals.push({ h, ...e.card }); used.add(h); }
  }
  // 3. 還不夠：用最近上架的商品補（商品編號越大越新）
  if (arrivals.length < NEW_MIN) {
    const newest = [...cardsNow.entries()]
      .filter(([h, c]) => !used.has(h) && showable(h, c.card))
      .sort((x, y) => (Number(y[1].card.id) || 0) - (Number(x[1].card.id) || 0));
    for (const [h, c] of newest) {
      if (arrivals.length >= NEW_MIN) break;
      arrivals.push({ h, ...c.card }); used.add(h);
    }
  }
  console.log(`本週新品：今天新上架 ${evNew}、重新上架 ${evBack}、補貨 ${evRestock}、價格變動 ${evPrice}；` +
    `最近 ${NEW_DAYS} 天有貨的 ${thisWeek} 個（最多放 ${NEW_MAX} 個），補滿後共 ${arrivals.length} 個` + (baseline ? '' : '（第一次執行，先記錄狀態，明天起開始比較）'));
  await fs.writeFile(NEW_STATE, '{"state":{\n' +
    Object.entries(state).map(([h, v]) => JSON.stringify(h) + ':' + JSON.stringify(v)).join(',\n') +
    '\n},"events":' + JSON.stringify(events) + '}\n');
  await fs.writeFile(NEW_OUT, JSON.stringify({ v: 1, updated: new Date().toISOString(), items: arrivals }, null, 1) + '\n');
}

main().catch((e) => {
  console.error('更新失敗：', e);
  process.exitCode = 1;
});
