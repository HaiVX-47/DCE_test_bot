import { sendZaloOAReply, sendZaloOAReplyWithMeta } from '../sender';

export const sendTestStarted: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendTestEnded: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendSessionLimitNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendExpressPreview: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendWorkflowReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendClosingReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendOpsHandoverNotice: typeof sendZaloOAReplyWithMeta = (userId, text) => sendZaloOAReplyWithMeta(userId, text);
export const sendPauseNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendChatbotReply: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendNegotiationNotice: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
export const sendIdleFollowUp: typeof sendZaloOAReply = (userId, text) => sendZaloOAReply(userId, text);
