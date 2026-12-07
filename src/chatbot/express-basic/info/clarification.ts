import { ThinkingLevel, type ModelCall } from '../../services/gemini-client';
import { ChainError, errorDetail, safeDetail } from '../../chains/trace';
import type { AITraceStep } from '../../../shared/types';
import type { ExpressFormInput, FormValidationIssue } from '../../../modules/forms/express/types';
import { INFORMATION_CLARIFICATION_SCHEMA } from './schema';
import { INFORMATION_CLARIFICATION_SYSTEM } from './prompt';
import { EXPRESS_BUSINESS_KNOWLEDGE } from '../knowledge';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export async function clarifyInformation(input: {
  customerMessage: string;
  history: Array<{ role: string; content: string }>;
  draft: ExpressFormInput;
  issues: FormValidationIssue[];
  call: ModelCall;
}): Promise<{ reply: string; traceSteps: AITraceStep[]; systemError: boolean }> {
  const traceSteps: AITraceStep[] = [];
  const modelInput = { customerMessage: input.customerMessage, history: input.history, acceptedDraft: input.draft, requiredClarifications: input.issues, businessKnowledge: EXPRESS_BUSINESS_KNOWLEDGE };
  const started = Date.now();
  try {
    const result = await input.call(INFORMATION_CLARIFICATION_SYSTEM, modelInput, INFORMATION_CLARIFICATION_SCHEMA, ThinkingLevel.MINIMAL);
    const elapsedMs = Date.now() - started;
    const metadata = isRecord(result.detail?.metadata) ? result.detail.metadata : {};
    const reply = isRecord(result.value) && typeof result.value.reply === 'string' ? result.value.reply.trim().slice(0, 2_000) : '';
    if (!reply) throw new Error('INFO_CLARIFICATION_EMPTY_REPLY');
    traceSteps.push({ node: 'info_clarification', status: 'ok', reason: 'GEMINI_ASKED_ONLY_REMAINING_FIELDS', elapsedMs, detail: safeDetail({ systemPrompt: INFORMATION_CLARIFICATION_SYSTEM, input: modelInput, historyCount: input.history.length, output: result.value, thinkingLevel: ThinkingLevel.MINIMAL, thoughtsTokenCount: metadata.thoughtsTokenCount ?? null, promptTokenCount: metadata.promptTokenCount ?? null, candidatesTokenCount: metadata.candidatesTokenCount ?? null, totalTokenCount: metadata.totalTokenCount ?? null, elapsedMs }) });
    return { reply, traceSteps, systemError: false };
  } catch (error) {
    const elapsedMs = Date.now() - started;
    const code = error instanceof ChainError ? error.code : 'GEMINI_ERROR';
    traceSteps.push({ node: 'info_clarification', status: 'error', reason: code, elapsedMs, detail: safeDetail({ systemPrompt: INFORMATION_CLARIFICATION_SYSTEM, input: modelInput, historyCount: input.history.length, thinkingLevel: ThinkingLevel.MINIMAL, errorCode: code, error: error instanceof ChainError ? { code: error.code, detail: error.detail } : errorDetail(error), elapsedMs }) });
    return { reply: '', traceSteps, systemError: true };
  }
}
