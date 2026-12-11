export const SMS_SERVICE_CHECK_INTERVAL_MS = 600_000;
const CHECK_TIMEOUT_MS = 15_000;
const FRESHNESS_MS = 30 * 60_000;

function validateConfiguration(config) {
  const missing = [];
  if (!/^\d+$/.test(String(config.zbsTemplateId || ''))) missing.push('ZBS_TEMPLATE_ID');
  if (config.zbsTokenMode !== 'sms_service') return { valid: missing.length === 0, missing };
  let url;
  try { url = new URL(config.smsServiceUrl); } catch { missing.push('SMS_SERVICE_URL'); }
  if (url && url.protocol !== 'https:') missing.push('SMS_SERVICE_URL_HTTPS');
  if (!String(config.smsServiceClientKey || '').trim()) missing.push('SMS_SERVICE_CLIENT_KEY');
  if (!/^\d{15,22}$/.test(String(config.smsServiceZaloOa || ''))) missing.push('SMS_SERVICE_ZALO_OA');
  return { valid: missing.length === 0, missing };
}

function errorCodeFor(error) {
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'TIMEOUT';
  return error?.code || error?.name || 'NETWORK_ERROR';
}

// Uses the existing SMS Service message endpoint with an intentionally incomplete
// request (no template/content). It never sends a ZBS or reads/refreshes a token.
export class SmsServiceMonitor {
  constructor({ config, fetchImpl = fetch, now = () => Date.now(), setIntervalImpl = setInterval, clearIntervalImpl = clearInterval,
    isZbsEnabled = () => Boolean(config.zbsEnabled), emit = () => {} }) {
    Object.assign(this, { config, fetchImpl, now, setIntervalImpl, clearIntervalImpl, isZbsEnabled, emit });
    this.timer = null;
    this.inFlight = null;
    this.status = {
      kind: 'zbs-health',
      state: 'UNVERIFIED',
      enabled: Boolean(isZbsEnabled()),
      intervalMs: SMS_SERVICE_CHECK_INTERVAL_MS,
      freshnessMs: FRESHNESS_MS,
      configurationValid: false,
      missingConfiguration: [],
      lastCheckedAt: null,
      nextCheckAt: null,
      connected: null,
      lastResult: 'Chưa kiểm tra',
      lastSuccessfulDeliveryAt: null,
      lastFailedDeliveryAt: null,
      lastDeliveryErrorCode: null,
      lastDeliveryFailure: null,
      lastSystemErrorAt: null,
      lastSystemErrorCode: null,
      lastSystemError: null,
    };
    this.#refreshState();
  }

  #refreshState() {
    const enabled = Boolean(this.isZbsEnabled());
    Object.assign(this.status, { enabled });
    if (this.inFlight) this.status.state = 'CHECKING';
    else if (!enabled) this.status.state = 'DISABLED';
    else if (!this.status.configurationValid) this.status.state = 'ERROR';
    else {
      const now = this.now();
      const recent = timestamp => timestamp && now - Date.parse(timestamp) <= FRESHNESS_MS;
      const systemErrorNewerThanDelivery = this.status.lastSystemErrorAt &&
        (!this.status.lastSuccessfulDeliveryAt || Date.parse(this.status.lastSystemErrorAt) > Date.parse(this.status.lastSuccessfulDeliveryAt));
      if (systemErrorNewerThanDelivery && recent(this.status.lastSystemErrorAt)) {
        this.status.state = 'ERROR';
      } else if (this.status.lastSuccessfulDeliveryAt && recent(this.status.lastSuccessfulDeliveryAt) &&
        this.status.connected === true && recent(this.status.lastCheckedAt)) {
        this.status.state = 'ONLINE';
      } else if (this.status.connected === false && recent(this.status.lastCheckedAt)) {
        this.status.state = 'ERROR';
      } else {
        this.status.state = 'UNVERIFIED';
      }
    }
    this.status.nextCheckAt = this.timer
      ? new Date(this.nextScheduledCheckAt || (this.now() + SMS_SERVICE_CHECK_INTERVAL_MS)).toISOString()
      : null;
    return this.status;
  }

  get publicStatus() {
    return { ...this.#refreshState(), missingConfiguration: [...this.status.missingConfiguration] };
  }

  async check() {
    if (this.inFlight) {
      await this.inFlight;
      return this.publicStatus;
    }
    this.status.lastCheckedAt = new Date(this.now()).toISOString();
    this.status.state = 'CHECKING';
    const task = this.#runCheck();
    this.inFlight = task;
    this.#refreshState();
    try { await task; }
    finally {
      if (this.inFlight === task) this.inFlight = null;
      this.#refreshState();
    }
    return this.publicStatus;
  }

  async #runCheck() {
    const configuration = validateConfiguration(this.config);
    this.status.configurationValid = configuration.valid;
    this.status.missingConfiguration = configuration.missing;
    if (!configuration.valid) {
      this.status.connected = null;
      this.status.lastResult = `Thiếu hoặc sai cấu hình: ${configuration.missing.join(', ')}`;
      this.emit('error', 'ZBS health check: cấu hình bắt buộc thiếu hoặc không hợp lệ.');
      return;
    }
    if (this.config.zbsTokenMode !== 'sms_service') {
      this.status.connected = null;
      this.status.lastResult = 'Không dùng SMS Service; chưa có phép kiểm tra an toàn cho chế độ token hiện tại.';
      return;
    }

    try {
      const response = await this.fetchImpl(this.config.smsServiceUrl, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', client: this.config.smsServiceClientKey },
        body: JSON.stringify({ phone: '0000000000' }),
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      let payload;
      try { payload = await response.json(); } catch { payload = null; }
      const message = String(payload?.error?.message || payload?.message || '');
      const expectedValidation = response.status === 400 && /must provide template code or content/i.test(message);

      if (response.status === 401 || response.status === 403) {
        this.status.connected = false;
        this.status.lastResult = `SMS Service từ chối xác thực (HTTP ${response.status}).`;
        this.#recordSystemError(`HTTP_${response.status}`, this.status.lastResult, 'SMS_SERVICE');
      } else if (response.status >= 500) {
        this.status.connected = false;
        this.status.lastResult = `SMS Service lỗi máy chủ (HTTP ${response.status}).`;
        this.#recordSystemError(`HTTP_${response.status}`, this.status.lastResult, 'SMS_SERVICE');
      } else if (expectedValidation || (response.ok && response.status < 300)) {
        this.status.connected = true;
        this.status.lastResult = expectedValidation
          ? 'SMS Service kết nối và nhận diện Client Key; probe không kiểm tra token Zalo.'
          : 'SMS Service phản hồi; chưa xác minh được khả năng gửi ZBS.';
        if (this.status.lastSystemErrorAt && this.status.lastSystemErrorScope === 'SMS_SERVICE') {
          this.status.lastSystemErrorAt = null;
          this.status.lastSystemErrorCode = null;
          this.status.lastSystemError = null;
          this.status.lastSystemErrorScope = null;
        }
      } else if (response.status >= 400) {
        this.status.connected = true;
        this.status.lastResult = `SMS Service phản hồi HTTP ${response.status}; chưa đủ căn cứ xác nhận gửi ZBS.`;
      } else {
        this.status.connected = null;
        this.status.lastResult = `Phản hồi SMS Service chưa được xác định (HTTP ${response.status}).`;
      }
    } catch (error) {
      const code = errorCodeFor(error);
      this.status.connected = false;
      this.status.lastResult = code === 'TIMEOUT'
        ? 'Hết thời gian chờ khi kết nối SMS Service.'
        : `Không kết nối được SMS Service (${code}).`;
      this.#recordSystemError(code, this.status.lastResult, 'SMS_SERVICE');
    }
  }

  #recordSystemError(code, reason, scope) {
    this.status.lastSystemErrorAt = new Date(this.now()).toISOString();
    this.status.lastSystemErrorCode = String(code || 'SYSTEM_ERROR').slice(0, 80);
    this.status.lastSystemError = String(reason || 'Lỗi hệ thống gửi ZBS.').slice(0, 240);
    this.status.lastSystemErrorScope = scope;
    this.emit('error', `ZBS health error: ${this.status.lastSystemErrorCode} (${scope}).`);
  }

  recordDelivery(result = {}) {
    const nowIso = new Date(this.now()).toISOString();
    if (result.status === 'sent') {
      this.status.lastSuccessfulDeliveryAt = nowIso;
      this.status.lastResult = 'Lần gửi ZBS thực tế gần nhất được dịch vụ xác nhận thành công.';
      this.status.lastSystemErrorAt = null;
      this.status.lastSystemErrorCode = null;
      this.status.lastSystemError = null;
      this.status.lastSystemErrorScope = null;
      this.#refreshState();
      return;
    }
    if (['dry-run', 'disabled', 'duplicate'].includes(result.status)) return;

    this.status.lastFailedDeliveryAt = nowIso;
    this.status.lastDeliveryErrorCode = String(result.errorCode ?? result.error ?? result.status ?? 'DELIVERY_FAILED').slice(0, 80);
    this.status.lastDeliveryFailure = String(result.reason || 'Lần gửi ZBS không thành công.').slice(0, 240);
    if (result.systemError === true) {
      this.#recordSystemError(this.status.lastDeliveryErrorCode, this.status.lastDeliveryFailure, result.errorScope || 'ZBS_DELIVERY');
    }
    this.#refreshState();
  }

  start() {
    if (this.timer) return;
    this.nextScheduledCheckAt = this.now() + SMS_SERVICE_CHECK_INTERVAL_MS;
    void this.check();
    this.timer = this.setIntervalImpl(() => {
      this.nextScheduledCheckAt = this.now() + SMS_SERVICE_CHECK_INTERVAL_MS;
      void this.check();
    }, SMS_SERVICE_CHECK_INTERVAL_MS);
    this.timer?.unref?.();
    this.#refreshState();
  }

  stop() {
    if (this.timer) this.clearIntervalImpl(this.timer);
    this.timer = null;
    this.nextScheduledCheckAt = null;
    this.#refreshState();
  }
}
