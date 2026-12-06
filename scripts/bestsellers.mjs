// 山姆百貨「本週熱銷」自動排行程式
// ------------------------------------------------------------
// 由 GitHub Actions 每天跑一次（見 .github/workflows/bestsellers.yml），
// 排出 40 個商品寫進 bestsellers.json，官網這兩個地方會讀它：
//   ・分類頁 /collections/本週熱銷（顯示 40 個）
//   ・首頁「BEST SELLER · 人氣精選｜本週熱銷」區塊（顯示前面幾個）
//
// 排行方式：
//   1. 從 GA4 讀最近 7 天每個商品的「購買數」和「加入購物車數」，
//      分數 = 購買數 × 3 + 加入購物車數，分數高的排前面（標籤：本週熱銷）。
//   2. 讀 hot.json 的熱門搜尋字，每個字挑 2 個名稱符合的商品
//      （標籤：大家都在搜），每 4 格穿插 1 個。
//   3. 逐一確認官網商品還在、有貨、沒有隱藏價格，缺貨的跳過。
//   4. bestsellers-blocklist.txt 裡列的商品（名稱包含那段字）永遠不排進來。
//   5. 每天換順序：第 1–8、9–20、21–40 名各自在段內打散（依台北日期，每天不同）
//
// 安全與隱私：
//   ・GA4 金鑰只從 GitHub Secret（環境變數 GA4_KEY）讀，不會印出來。
//   ・專案是公開的，所以 bestsellers.json 只放官網上本來就看得到的資料
//     （商品網址、名稱、圖片、售價），不放購買數、加入購物車數等銷售數字，
//     執行紀錄也不印這些數字。
//   ・GA4 的資料或熱門搜尋讀不到時，不覆蓋舊檔，官網繼續顯示上一次的排行。

import fs from 'node:fs/promises';
import crypto from 'node:crypto';

const PROPERTY = process.env.GA4_PROPERTY || '386380328';
const DAYS = Number(process.env.BEST_DAYS || 7);
const TOTAL = Number(process.env.BEST_TOTAL || 40);
const BANDS = [[0, 8], [8, 20], [20, 40]];   // 每天在這幾段內各自打散順序
const SEARCH_EVERY = Number(process.env.BEST_SEARCH_EVERY || 4);  // 每幾格放 1 個「大家都在搜」
const PER_KEYWORD = Number(process.env.BEST_PER_KEYWORD || 2);    // 每個搜尋字最多挑幾個商品
const MIN_KEEP = Number(process.env.BEST_MIN_KEEP || 12);         // 有貨的商品少於這個數就不覆蓋
const BASE = process.env.SAM_BASE || 'https://www.samstore.com.tw';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://analyticsdata.googleapis.com';
const OUT = process.env.BEST_OUT || 'bestsellers.json';
const UA = 'samstore-search-updater (+https://github.com/cwh19870422/samstore-search)';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function getAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({
    iss: key.client_email,
    scope: 'https://www.googleapis.com/auth/analytics.readonly',
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600,
  }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(header + '.' + claim);
  const jwt = header + '.' + claim + '.' + b64url(signer.sign(key.private_key));
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt,
  });
  if (!res.ok) throw new Error('取得 Google 授權失敗（HTTP ' + res.status + '）');
  return (await res.json()).access_token;
}

async function fetchItemStats(token) {
  const res = await fetch(`${API_BASE}/v1beta/properties/${PROPERTY}:runReport`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({
      dateRanges: [{ startDate: DAYS + 'daysAgo', endDate: 'today' }],
      dimensions: [{ name: 'itemName' }],
      metrics: [{ name: 'itemsPurchased' }, { name: 'itemsAddedToCart' }, { name: 'itemsViewed' }],
      limit: 5000,
    }),
  });
  if (!res.ok) throw new Error('讀取 GA4 商品報表失敗（HTTP ' + res.status + '）');
  const data = await res.json();
  return (data.rows || []).map((r) => ({
    name: r.dimensionValues[0].value,
    bought: Number(r.metricValues[0].value) || 0,
    carts: Number(r.metricValues[1].value) || 0,
    views: Number(r.metricValues[2].value) || 0,
  }));
}

// 跟官網搜尋框同一套比對方式：不分大小寫、忽略空白和連字號
function norm(s) { return String(s).toLowerCase().replace(/[\s\-_．.·・]/g, ''); }

async function getProduct(handle) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(BASE + '/products/' + encodeURIComponent(handle) + '.json', {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
      });
      if (res.status === 404) return null;
      if (res.status === 429 || res.status >= 500) { await sleep(5000 * attempt); continue; }
      if (!res.ok) return null;
      return await res.json();
    } catch {
      await sleep(3000 * attempt);
    }
  }
  return null;
}

function toCard(p, tag, blocked) {
  if (!p || !p.handle || !p.title || p.hide_price || blocked(p.title)) return null;
  const vs = (p.variants || []).filter((v) => v.available);
  if (!p.available || !vs.length) return null;
  const prices = vs.map((v) => Number(v.price)).filter((n) => n > 0);
  if (!prices.length) return null;
  const fi = p.featured_image || (p.photo_urls && p.photo_urls[0]) || {};
  const img = fi.large || fi.grande || fi.medium || fi.original || '';
  if (!img) return null;
  return {
    h: p.handle,
    id: p.id,
    t: String(p.title).trim(),
    s: String(p.slogan || '').trim().slice(0, 60),   // 商品自己在後台設定的標語，官網商品卡會顯示
    img,
    min: Math.min(...prices),
    max: Math.max(...prices),
    tag,
  };
}

async function main() {
  if (!process.env.GA4_KEY) throw new Error('找不到 GA4_KEY，請確認 GitHub Secret 已設定。');
  const key = JSON.parse(process.env.GA4_KEY);
  const products = JSON.parse(await fs.readFile('products.json', 'utf8')).items || [];
  let keywords = [];
  try { keywords = JSON.parse(await fs.readFile('hot.json', 'utf8')).keywords || []; } catch { /* 沒有熱門搜尋就只排銷售 */ }

  let blocklist = [];
  try {
    blocklist = (await fs.readFile('bestsellers-blocklist.txt', 'utf8')).split(/\r?\n/)
      .map((x) => x.trim()).filter((x) => x && !x.startsWith('#')).map(norm);
  } catch { /* 沒有排除名單就算了 */ }
  const blocked = (title) => { const n = norm(title); return blocklist.some((b) => n.includes(b)); };

  // 商品名稱 → 網址代號（同名的取第一個）
  const byName = new Map();
  for (const [t, h] of products) {
    const k = norm(t);
    if (!byName.has(k)) byName.set(k, h);
  }

  const stats = await fetchItemStats(await getAccessToken(key));
  const viewsByHandle = new Map();
  const sellers = [];
  for (const s of stats) {
    const h = byName.get(norm(s.name));
    if (!h) continue;
    viewsByHandle.set(h, (viewsByHandle.get(h) || 0) + s.views);
    const score = s.bought * 3 + s.carts;
    if (score > 0) sellers.push({ h, score, views: s.views });
  }
  sellers.sort((a, b) => b.score - a.score || b.views - a.views);

  // 熱門搜尋字配對商品：名稱符合的商品裡，挑最近 7 天最多人看的
  const searchPicks = [];
  for (const kw of keywords) {
    const terms = String(kw).trim().split(/\s+/).map(norm).filter(Boolean);
    if (!terms.length) continue;
    const matches = products
      .filter(([t]) => { const n = norm(t); return terms.every((x) => n.includes(x)); })
      .map(([, h]) => h)
      .sort((a, b) => (viewsByHandle.get(b) || 0) - (viewsByHandle.get(a) || 0));
    let n = 0;
    for (const h of matches) {
      if (n >= PER_KEYWORD) break;
      searchPicks.push(h);
      n++;
    }
  }

  // 依序檢查官網商品，缺貨、下架的跳過
  const used = new Set();
  const cards = [];
  const nextFrom = async (list, getH, tag, idxRef) => {
    while (idxRef.i < list.length) {
      const h = getH(list[idxRef.i++]);
      if (used.has(h)) continue;
      used.add(h);
      const c = toCard(await getProduct(h), tag, blocked);
      await sleep(300);
      if (c) return c;
    }
    return null;
  };
  const sRef = { i: 0 }, gRef = { i: 0 };
  while (cards.length < TOTAL) {
    const wantSearch = (cards.length + 1) % SEARCH_EVERY === 0;
    let c = null;
    if (wantSearch) c = await nextFrom(searchPicks, (h) => h, '大家都在搜', sRef);
    if (!c) c = await nextFrom(sellers, (x) => x.h, '本週熱銷', gRef);
    if (!c && !wantSearch) c = await nextFrom(searchPicks, (h) => h, '大家都在搜', sRef);
    if (!c) break;
    cards.push(c);
  }

  // 每天換順序（分段打散）：第 1–8、9–20、21–40 名各自在段內洗牌，
  // 用「台北日期」當種子，所以同一天怎麼跑都一樣，隔天就不同
  const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
  let seed = [...day].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (const [from, to] of BANDS) {
    for (let i = Math.min(to, cards.length) - 1; i > from; i--) {
      const j = from + Math.floor(rand() * (i - from + 1));
      [cards[i], cards[j]] = [cards[j], cards[i]];
    }
  }

  const hot = cards.filter((c) => c.tag === '本週熱銷').length;
  console.log(`GA4 最近 ${DAYS} 天有銷售或加購物車的商品 ${sellers.length} 個；熱門搜尋字 ${keywords.length} 個。`);
  console.log(`這次排出 ${cards.length} 個有貨商品（本週熱銷 ${hot} 個、大家都在搜 ${cards.length - hot} 個）。`);

  if (cards.length < MIN_KEEP) {
    console.log(`有貨商品少於 ${MIN_KEEP} 個，這次不覆蓋，官網繼續顯示上一次的排行。`);
    return;
  }
  await fs.writeFile(OUT, JSON.stringify({ v: 1, updated: new Date().toISOString(), items: cards }, null, 1) + '\n');
}

main().catch((e) => {
  console.error('本週熱銷更新失敗：' + e.message);
  process.exitCode = 1;
});
