import React, { useEffect, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import type { ExpressFormInput, FormValidationResult } from '../../../modules/forms/express/types';
import { shouldSyncExpressBasicQuoteToChat } from '../../utils/express-basic-quote-sync';

export type ExpressBasicQuoteView = { quoteVersion: number; draftVersion: number; status: 'SUCCESS' | 'UNAVAILABLE' | 'ERROR'; source: 'CHAT' | 'FORM'; services: Array<{ routeCode: string; serviceCode: string; serviceName: string; customerQuoteVnd: number; estimatedTransitTime: string; chargeableWeightKg: number }>; reply: string; createdAt: number };
type QuoteView = ExpressBasicQuoteView;
type State = { formSent: boolean; closed: boolean; intent: string | null; draft: ExpressFormInput; draftVersion: number; validation?: FormValidationResult; quoteHistory?: QuoteView[] };
const show = (value: unknown) => typeof value === 'string' && value.trim() ? value : 'Chưa có';

export function ExpressBasicContextPanel({ experimentId, state, onDraftUpdate, onReset, onQuoteAvailable }: { experimentId: string; state: State; onDraftUpdate: (next: Partial<State>) => void; onReset: () => void; onQuoteAvailable: (quote: QuoteView) => void }) {
  const updateRef = useRef(onDraftUpdate);
  const quoteRef = useRef(onQuoteAvailable);
  const [syncState, setSyncState] = useState('');
  useEffect(() => { updateRef.current = onDraftUpdate; }, [onDraftUpdate]);
  useEffect(() => { quoteRef.current = onQuoteAvailable; }, [onQuoteAvailable]);
  useEffect(() => {
    if (state.closed) { setSyncState('Phiên đã kết thúc'); return; }
    let active = true;
    const poll = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const response = await fetch(`/api/express-basic/session/${encodeURIComponent(experimentId)}`, { cache: 'no-store' });
        if (response.status === 404) { if (active) setSyncState('Chưa có dữ liệu phiên'); return; }
        if (!response.ok) throw new Error('SESSION_READ_FAILED');
        const result = await response.json();
        if (!active) return;
        updateRef.current({
          formSent: Boolean(result.formSent), closed: Boolean(result.closed), intent: result.intent || null,
          draft: result.draft, draftVersion: result.version, validation: result.validation, quoteHistory: result.quoteHistory || [],
        });
        const latestQuote = Array.isArray(result.quoteHistory) ? result.quoteHistory.at(-1) as QuoteView | undefined : undefined;
        if (latestQuote?.reply && shouldSyncExpressBasicQuoteToChat(latestQuote)) quoteRef.current(latestQuote);
        setSyncState(`Đồng bộ · v${result.version}`);
      } catch { if (active) setSyncState('Không thể đồng bộ'); }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 3_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [experimentId, state.closed]);
  const draft = state.draft;
  return <section className="flex h-full min-h-0 flex-col overflow-hidden rounded-2xl border border-violet-200 bg-white shadow-sm">
    <header className="border-b border-violet-100 bg-violet-50/70 p-5">
      <p className="text-xs font-semibold uppercase tracking-widest text-violet-700">Khung ngữ cảnh độc lập</p>
      <h2 className="mt-2 text-lg font-bold text-slate-900">Express Basic</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-600">Gemini phân loại, trích xuất và hỏi phần còn thiếu. Rule Base kiểm tra dữ liệu. Báo giá bên dưới chỉ là mô phỏng cục bộ.</p>
    </header>
    <div className="flex-1 space-y-4 overflow-y-auto p-5">
      <div className={'rounded-xl p-3 text-sm ' + (state.closed ? 'bg-slate-100 text-slate-700' : 'bg-emerald-50 text-emerald-800')}>
        <p className="font-semibold">Phiên: {state.closed ? 'Đã kết thúc' : 'Đang hoạt động'}</p>
        <p className="mt-1 text-xs">Intent gần nhất: {state.intent || 'Chưa phân loại'} · Form: {state.formSent ? 'đã đề xuất' : 'chưa đề xuất'}</p>
        <p className="mt-1 text-xs">Draft v{state.draftVersion} · {syncState || 'Đang kết nối'}</p>
      </div>
      <section className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Draft vận chuyển</h3>
        <Field label="Địa chỉ lấy hàng" value={show(draft.pickup)} />
        <Field label="Địa chỉ giao hàng" value={show(draft.destination)} />
        <Field label="Thời gian giao nhận" value={show(draft.deliveryTime)} />
        <Field label="Ghi chú" value={show(draft.notes)} />
        <div className="space-y-2 rounded-xl border border-slate-200 p-3">
          <p className="text-xs font-semibold text-slate-600">Hàng hóa ({draft.items.length})</p>
          {draft.items.length ? draft.items.map((item, index) => <div key={item.id} className="rounded-lg bg-slate-50 p-2 text-sm">
            <p className="font-medium text-slate-800">{index + 1}. {item.name || 'Chưa có tên'}</p>
            <p className="mt-1 text-xs text-slate-500">Cân nặng: {item.weight == null ? 'Chưa có' : `${item.weight} ${item.weightUnit}`} · Kích thước: {item.dimensions ? `${item.dimensions.length} × ${item.dimensions.width} × ${item.dimensions.height} cm` : 'Chưa có'}</p>
          </div>) : <p className="text-sm text-slate-500">Chưa có mặt hàng.</p>}
        </div>
      </section>
      {state.validation && <section className="space-y-2">
        <h3 className="text-xs font-bold uppercase tracking-wide text-slate-500">Rule Base validation</h3>
        <p className="text-xs text-slate-600">Trạng thái: {state.validation.status === 'VALID' ? 'Hợp lệ' : 'Cần làm rõ'}</p>
        {Object.keys(state.validation.accepted).length > 0 && <pre className="max-h-48 overflow-auto rounded-lg bg-emerald-50 p-3 text-xs text-emerald-900">{JSON.stringify(state.validation.accepted, null, 2)}</pre>}
        {state.validation.rejected.map((issue, index) => <div key={`${issue.field}-${issue.code}-${index}`} className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900"><strong>{issue.field} · {issue.code}</strong><p>{issue.message}</p></div>)}
      </section>}
      {state.quoteHistory?.length ? <section className="space-y-2 rounded-xl border border-violet-200 bg-violet-50 p-3">
        <h3 className="text-xs font-bold uppercase tracking-wide text-violet-800">Lịch sử báo giá</h3>
        {state.quoteHistory.slice(-5).reverse().map((quote) => <div key={quote.quoteVersion} className="rounded-lg border border-violet-100 bg-white p-3 text-xs">
          <p className="font-semibold text-slate-800">Báo giá v{quote.quoteVersion} · {quote.status === 'SUCCESS' ? 'Thành công' : quote.status === 'UNAVAILABLE' ? 'Chưa có giá' : 'Lỗi tính giá'} · {quote.source}</p>
          <p className="mt-1 whitespace-pre-line text-slate-700">{quote.reply}</p>
        </div>)}
      </section> : null}
    </div>
    <footer className="border-t border-slate-200 bg-slate-50 p-4">
      <button type="button" onClick={onReset} className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-slate-100"><RotateCcw className="h-4 w-4" /> Tạo phiên thử mới</button>
    </footer>
  </section>;
}
function Field({ label, value }: { label: string; value: string }) {
  return <div className="rounded-lg border border-slate-200 px-3 py-2"><p className="text-[11px] text-slate-500">{label}</p><p className="break-words text-sm font-medium text-slate-800">{value}</p></div>;
}
