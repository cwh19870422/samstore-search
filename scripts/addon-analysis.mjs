// 一次性分析：加購商品建議用。讀 GA4 訂單明細，結果只寫到 out.json（之後加密才上傳，不印在紀錄裡）
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
const PROPERTY = '386380328';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const b64url = (b) => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
async function token(key) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const c = b64url(JSON.stringify({ iss: key.client_email, scope: 'https://www.googleapis.com/auth/analytics.readonly', aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const s = crypto.createSign('RSA-SHA256'); s.update(h + '.' + c);
  const jwt = h + '.' + c + '.' + b64url(s.sign(key.private_key));
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + jwt });
  return (await r.json()).access_token;
}
async function report(t, body) {
  const rows = []; let offset = 0;
  for (;;) {
    const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${PROPERTY}:runReport`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + t }, body: JSON.stringify({ ...body, limit: 10000, offset }) });
    const j = await r.json();
    if (!r.ok) return { error: j.error && j.error.message };
    for (const x of j.rows || []) rows.push([...x.dimensionValues.map((d) => d.value), ...x.metricValues.map((m) => Number(m.value))]);
    offset += 10000; if (offset >= (j.rowCount || 0)) break;
  }
  return rows;
}
const key = JSON.parse(process.env.GA4_KEY);
const t = await token(key);
const range = [{ startDate: '2025-01-01', endDate: 'today' }];
const out = {};
out.txItems = await report(t, { dateRanges: range, dimensions: [{ name: 'transactionId' }, { name: 'date' }, { name: 'itemName' }], metrics: [{ name: 'itemsPurchased' }, { name: 'itemRevenue' }] });
out.txRev = await report(t, { dateRanges: range, dimensions: [{ name: 'transactionId' }, { name: 'date' }], metrics: [{ name: 'purchaseRevenue' }] });
out.items90 = await report(t, { dateRanges: [{ startDate: '90daysAgo', endDate: 'today' }], dimensions: [{ name: 'itemName' }], metrics: [{ name: 'itemsViewed' }, { name: 'itemsAddedToCart' }, { name: 'itemsPurchased' }, { name: 'itemRevenue' }] });
out.cats = await report(t, { dateRanges: [{ startDate: '90daysAgo', endDate: 'today' }], dimensions: [{ name: 'itemName' }, { name: 'itemCategory' }], metrics: [{ name: 'itemsViewed' }] });
await fs.writeFile('out.json', JSON.stringify(out));
console.log('完成');
