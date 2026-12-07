import React, { useCallback, useEffect, useState } from 'react';
import { Clock3, RefreshCw, X } from 'lucide-react';

type TestSession = {
  id: string; customerId: string; createdAt: number; expiresAt: number; expiresInMs: number;
  customerMessageCount: number; consecutiveSpamCount: number; isPaused: boolean; pauseReason: string | null;
};
type SessionDetail = TestSession & {
  messages: Array<{ role: 'user' | 'model'; content: string; timestamp: number; aiTrace?: unknown }>;
  express: null | { draft: unknown; validation: unknown; quoteHistory: unknown[]; draftVersion: number; status: string };
};

function pretty(value: unknown): string {
  return JSON.stringify(value, null, 2) || 'Chưa có dữ liệu';
}

export function TestSessionsModal({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) {
  const [sessions, setSessions] = useState<TestSession[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [error, setError] = useState('');

  const loadSessions = useCallback(async () => {
    try {
      const response = await fetch('/api/crm/test-sessions', { cache: 'no-store' });
      if (!response.ok) throw new Error(`Không tải được danh sách (${response.status})`);
      const data = await response.json();
      const list = Array.isArray(data) ? data as TestSession[] : [];
      setSessions(list);
      setSelectedId((current) => current && list.some((session) => session.id === current) ? current : list[0]?.id || '');
      setError('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Không tải được dữ liệu.'); }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    if (!id) { setDetail(null); return; }
    try {
      const response = await fetch(`/api/crm/test-sessions/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (response.status === 404) { setDetail(null); await loadSessions(); return; }
      if (!response.ok) throw new Error(`Không tải được phiên (${response.status})`);
      setDetail(await response.json() as SessionDetail);
    } catch (e) { setError(e instanceof Error ? e.message : 'Không tải được chi tiết phiên.'); }
  }, [loadSessions]);

  useEffect(() => {
    if (!isOpen) return;
    void loadSessions();
    const timer = window.setInterval(() => { void loadSessions(); }, 3000);
    return () => window.clearInterval(timer);
  }, [isOpen, loadSessions]);

  useEffect(() => {
    if (!isOpen || !selectedId) { setDetail(null); return; }
    void loadDetail(selectedId);
    const timer = window.setInterval(() => { void loadDetail(selectedId); }, 3000);
    return () => window.clearInterval(timer);
  }, [isOpen, selectedId, loadDetail]);

  if (!isOpen) return null;
  const remaining = detail ? Math.max(0, Math.ceil(detail.expiresInMs / 60000)) : 0;
  return <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-3" role="dialog" aria-modal="true" aria-label="Zalo Test Sessions">
    <section className="flex h-[90vh] max-h-[900px] w-full max-w-6xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
      <header className="flex items-center justify-between border-b border-slate-200 bg-slate-50 px-5 py-4">
        <div><h2 className="text-lg font-bold text-slate-900">Zalo Test Sessions</h2><p className="text-sm text-slate-500">Phiên sandbox riêng, tự xóa sau 30 phút</p></div>
        <div className="flex gap-2"><button onClick={() => void loadSessions()} className="rounded-lg border px-3 py-2 text-sm"><RefreshCw className="mr-1 inline h-4 w-4" />Làm mới</button><button onClick={onClose} aria-label="Đóng" className="rounded-lg p-2 text-slate-500 hover:bg-slate-200"><X className="h-5 w-5" /></button></div>
      </header>
      <div className="grid min-h-0 flex-1 md:grid-cols-[280px_1fr]">
        <aside className="overflow-y-auto border-b border-slate-200 p-3 md:border-b-0 md:border-r">
          {error && <p className="mb-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-700">{error}</p>}
          {!sessions.length && <p className="p-4 text-sm text-slate-500">Hiện không có phiên thử nghiệm đang hoạt động.</p>}
          {sessions.map((session) => <button key={session.id} onClick={() => setSelectedId(session.id)} className={'mb-2 w-full rounded-xl border p-3 text-left ' + (session.id === selectedId ? 'border-blue-400 bg-blue-50' : 'border-slate-200 hover:bg-slate-50')}>
            <strong className="block truncate text-sm">{session.customerId}</strong><span className="mt-1 block truncate font-mono text-xs text-slate-500">{session.id}</span><span className="mt-2 block text-xs text-slate-600">{session.isPaused ? 'Đang tạm dừng' : 'Đang hoạt động'} · {session.customerMessageCount}/20 tin</span>
          </button>)}
        </aside>
        <main className="min-h-0 overflow-y-auto p-4 sm:p-6">
          {!detail ? <p className="text-sm text-slate-500">Chọn một phiên để xem dữ liệu.</p> : <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-emerald-50 p-4 text-emerald-900"><div><strong>{detail.isPaused ? 'Phiên đã tạm dừng' : 'Phiên đang hoạt động'}</strong><p className="mt-1 text-sm">{detail.customerId} · {detail.customerMessageCount}/20 tin · spam liên tiếp {detail.consecutiveSpamCount}/3</p></div><span className="inline-flex items-center gap-1 text-sm"><Clock3 className="h-4 w-4" />Còn khoảng {remaining} phút</span></div>
            <section><h3 className="mb-2 font-semibold">Hội thoại Test</h3><div className="max-h-72 space-y-2 overflow-y-auto rounded-xl border bg-slate-50 p-3">{detail.messages.map((message, index) => <div key={`${message.timestamp}-${index}`} className={'max-w-[90%] whitespace-pre-wrap rounded-xl p-3 text-sm ' + (message.role === 'user' ? 'ml-auto bg-blue-600 text-white' : 'bg-white text-slate-800 shadow-sm')}><div>{message.content}</div><time className="mt-1 block text-[10px] opacity-70">{new Date(message.timestamp).toLocaleTimeString('vi-VN')}</time></div>)}</div></section>
            <section className="grid gap-4 lg:grid-cols-2"><div><h3 className="mb-2 font-semibold">Draft & Validation</h3><pre className="max-h-80 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{pretty(detail.express ? { draftVersion: detail.express.draftVersion, status: detail.express.status, draft: detail.express.draft, validation: detail.express.validation } : null)}</pre></div><div><h3 className="mb-2 font-semibold">Quote History</h3><pre className="max-h-80 overflow-auto rounded-xl bg-slate-950 p-3 text-xs text-slate-100">{pretty(detail.express?.quoteHistory || [])}</pre></div></section>
          </div>}
        </main>
      </div>
    </section>
  </div>;
}
