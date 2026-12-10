// Does NOT refresh Zalo OAuth tokens. It only checks the SMS Service HTTP
// route + client authorization without a template/content (no message is sent).
export class SmsServiceMonitor {
  constructor({ config, fetchImpl = fetch, now = () => Date.now(), setIntervalImpl = setInterval, clearIntervalImpl = clearInterval }) {
    Object.assign(this, { config, fetchImpl, now, setIntervalImpl, clearIntervalImpl });
    this.timer = null;
    this.status = { kind: 'gateway-check-only', intervalHours: config.smsServiceCheckIntervalHours,
      lastCheckedAt: null, connected: null, lastResult: 'Chưa kiểm tra',
      oauthRefreshOwner: 'SMS Service (không thể đọc token qua API hiện tại)' };
  }
  async check() {
    this.status.lastCheckedAt = new Date(this.now()).toISOString();
    try {
      const response = await this.fetchImpl(this.config.smsServiceUrl, {
        method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', client: this.config.smsServiceClientKey },
        body: JSON.stringify({ phone: '0000000000' }), // no template => cannot send ZBS
        signal: AbortSignal.timeout(Math.min(this.config.zbsTimeoutMs, 15000)),
      });
      let payload;
      try { payload = await response.json(); } catch { payload = null; }
      const accepted = response.status === 400 &&
        /must provide template code or content/i.test(payload?.error?.message || '');
      this.status.connected = accepted;
      this.status.lastResult = accepted
        ? 'SMS Service API và Client Key hoạt động (không xác minh token Zalo)'
        : `Không xác nhận được SMS API/auth: HTTP ${response.status}`;
    } catch (error) {
      this.status.connected = false;
      this.status.lastResult = `Không liên lạc được SMS Service (${error?.name || 'network'})`;
    }
    return this.status.connected;
  }
  start() {
    if (this.config.zbsTokenMode !== 'sms_service' || !this.config.smsServiceClientKey) return;
    void this.check();
    this.timer = this.setIntervalImpl(() => { void this.check(); }, this.config.smsServiceCheckIntervalHours * 3600_000);
    this.timer?.unref?.();
  }
  stop() { if (this.timer) this.clearIntervalImpl(this.timer); this.timer = null; }
}
