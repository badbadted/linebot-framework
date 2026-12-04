/**
 * 小帥主對話（Luna）專用入口的門檻：只收同一台機器直接打進來的請求。
 *
 * /x/* 不經 /api 的管理驗證，而且 Cloudflare 通道進來的連線在本機看起來也是 127.0.0.1，
 * 所以除了來源位址，還要擋代理標頭、檢查 Host、要求自訂標頭與 JSON（擋瀏覽器跨站送表單）。
 * 不通過一律回 404，不透露有這支 API。
 */

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded'];

/**
 * @returns {string|null} 擋下的原因，null = 放行
 */
export function checkInternalRequest(req, port) {
  const addr = req.socket?.remoteAddress || '';
  if (!LOOPBACK.has(addr)) return 'not loopback';
  for (const h of PROXY_HEADERS) if (req.headers[h] != null) return `proxy header ${h}`;
  const host = String(req.headers.host || '').toLowerCase();
  if (!port || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) return 'bad host';
  if (req.headers['x-sop-internal'] !== 'luna') return 'missing header';
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return 'not json';
  return null;
}
