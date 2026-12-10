import { createHash, timingSafeEqual } from 'node:crypto';

// Tokens are accepted in memory for a single operator-triggered update, then
// forwarded to SMS Service. Never return them, print them or persist locally.
const digest = value => createHash('sha256').update(value, 'utf8').digest();
const safeEqual = (left, right) => timingSafeEqual(digest(left), digest(right));

async function readBody(req, limit = 24_000) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('Request quá lớn'), { statusCode: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object');
    return value;
  } catch {
    throw Object.assign(new Error('JSON không hợp lệ'), { statusCode: 400 });
  }
}

function publicError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

export function createTokenAdmin({ config, fetchImpl = fetch, now = () => Date.now() }) {
  // Throttle brute-force attempts; no authentication secret goes to the browser.
  const attempts = new Map();
  const status = { enabled: config.tokenAdminEnabled, configured: false,
    owner: 'SMS Service / MongoDB', lastUpdatedAt: null, lastResult: null };
  status.configured = Boolean(config.tokenAdminEnabled &&
    config.tokenAdminPassword?.length >= 16 &&
    !/^CHANGE_ME|^YOUR_|^REPLACE_/i.test(config.tokenAdminPassword) &&
    config.smsServiceAdminClientKey &&
    !/^CHANGE_ME|^YOUR_|^REPLACE_/i.test(config.smsServiceAdminClientKey));

  function publicStatus() {
    return {
      enabled: status.enabled, configured: status.configured,
      oaId: config.smsServiceZaloOa,
      lastUpdatedAt: status.lastUpdatedAt,
      lastResult: status.lastResult,
      note: 'Cập nhật token trong MongoDB production qua SMS Service; không kiểm chứng token trên Zalo và không lưu token tại Call Monitoring.',
    };
  }

  async function update(req) {
    if (!status.enabled) throw publicError('Chức năng quản trị token đang tắt', 403);
    if (!status.configured) throw publicError('Chưa cấu hình TOKEN_ADMIN_PASSWORD hoặc SMS_SERVICE_ADMIN_CLIENT_KEY', 503);
    if (!/\bapplication\/json\b/i.test(req.headers['content-type'] || ''))
      throw publicError('Chỉ chấp nhận Content-Type application/json', 415);
    // Browser request is same-origin; curl may omit Origin, but still needs password.
    if (req.headers.origin) {
      let origin;
      try { origin = new URL(req.headers.origin); } catch { throw publicError('Origin không hợp lệ', 403); }
      if (!['http:', 'https:'].includes(origin.protocol) || origin.host !== req.headers.host)
        throw publicError('Chỉ chấp nhận request cùng origin', 403);
    }
    const ip = req.socket.remoteAddress || 'unknown';
    const record = attempts.get(ip) || { count: 0, since: now() };
    if (now() - record.since > 15 * 60_000) { record.count = 0; record.since = now(); }
    if (record.count >= 5) throw publicError('Quá nhiều lần xác thực sai; thử lại sau 15 phút', 429);
    const body = await readBody(req);
    if (!safeEqual(String(body.adminPassword || ''), config.tokenAdminPassword)) {
      record.count++;
      attempts.set(ip, record);
      throw publicError('Mật khẩu quản trị không hợp lệ', 401);
    }
    attempts.delete(ip);
    const oa_id = String(body.oa_id || '').trim();
    const oa_name = String(body.oa_name || '').trim();
    const access_token = String(body.access_token || '').trim();
    const refresh_token = String(body.refresh_token || '').trim();
    if (oa_id !== config.smsServiceZaloOa)
      throw publicError('OA ID phải trùng OA đã cấu hình để tránh cập nhật nhầm tài khoản', 400);
    if (!/^\d{15,22}$/.test(oa_id) || oa_name.length > 120)
      throw publicError('OA ID hoặc tên OA không hợp lệ', 400);
    if (![access_token, refresh_token].every(t => t.length >= 16 && t.length <= 8192 && !/[\r\n]/.test(t)))
      throw publicError('Cần nhập cả Access Token và Refresh Token hợp lệ về định dạng', 400);
    if (body.confirmReplace !== true)
      throw publicError('Phải xác nhận thao tác ghi đè token production', 400);
    const destination = new URL(config.smsServiceAdminUrl);
    const sending = new URL(config.smsServiceUrl);
    if (destination.protocol !== 'https:' || destination.host !== sending.host)
      throw publicError('URL quản trị phải cùng host HTTPS với SMS Service', 503);

    let response;
    try {
      response = await fetchImpl(destination, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', client: config.smsServiceAdminClientKey },
        body: JSON.stringify({ oa_id, oa_name, access_token, refresh_token }),
        signal: AbortSignal.timeout(config.smsServiceAdminTimeoutMs),
      });
    } catch {
      status.lastResult = 'Không xác định kết quả cập nhật (network/timeout); kiểm tra trước khi gửi lại.';
      throw publicError(status.lastResult, 502);
    }
    if (!response.ok) {
      status.lastResult = `SMS Service từ chối cập nhật: HTTP ${response.status}.`;
      throw publicError(status.lastResult, 502);
    }
    // add_token returns HTTP 200 + {}, but does NOT validate token with Zalo.
    status.lastUpdatedAt = new Date(now()).toISOString();
    status.lastResult = 'SMS Service xác nhận đã lưu cặp token; chưa kiểm chứng token với Zalo.';
    return { ok: true, updatedAt: status.lastUpdatedAt, message: status.lastResult };
  }
  return { status, publicStatus, update };
}
