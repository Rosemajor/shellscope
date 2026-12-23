'use strict';

const { AppError, array, object, oneOf, safeError, text } = require('./common.cjs');

function chatEndpoint(baseUrl) {
  const base = text(baseUrl, 'settings.ai.baseUrl', { min: 0, max: 2048 }).trim().replace(/\/+$/, '');
  if (!base) throw new AppError('An AI base URL is required; no official endpoint is configured', 'AI_NOT_CONFIGURED');
  let url;
  try { url = new URL(base.endsWith('/chat/completions') ? base : `${base}/chat/completions`); } catch { throw new AppError('AI base URL is invalid', 'INVALID_AI_URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('AI base URL must use http or https', 'INVALID_AI_URL');
  if (url.username || url.password || url.hash || url.search) throw new AppError('AI base URL must not contain credentials, a query, or a fragment', 'INVALID_AI_URL');
  return url;
}

function normalizeMessages(value) {
  const messages = array(value, 'messages', { min: 1, max: 200 });
  let bytes = 0;
  return messages.map((message, index) => {
    const item = object(message, `messages[${index}]`, 512 * 1024);
    const role = oneOf(item.role, `messages[${index}].role`, ['system', 'developer', 'user', 'assistant', 'tool']);
    const content = text(item.content, `messages[${index}].content`, { min: 0, max: 512 * 1024 });
    bytes += Buffer.byteLength(content, 'utf8');
    if (bytes > 1024 * 1024) throw new AppError('AI messages exceed the 1 MiB limit', 'AI_REQUEST_TOO_LARGE');
    const result = { role, content };
    if (item.name !== undefined) result.name = text(item.name, `messages[${index}].name`, { min: 1, max: 128, allowEmpty: false });
    if (item.tool_call_id !== undefined) result.tool_call_id = text(item.tool_call_id, `messages[${index}].tool_call_id`, { min: 1, max: 256, allowEmpty: false });
    return result;
  });
}

async function readLimited(response, maxBytes) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let size = 0;
  let result = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new AppError('AI response exceeded the 4 MiB limit', 'AI_RESPONSE_TOO_LARGE');
      }
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

async function aiChat(messagesValue, settingsValue) {
  const settings = object(settingsValue, 'settings', 128 * 1024);
  const ai = object(settings.ai, 'settings.ai', 64 * 1024);
  const url = chatEndpoint(ai.baseUrl);
  const model = text(ai.model || '', 'settings.ai.model', { max: 256 });
  const apiKey = ai.apiKey === undefined || ai.apiKey === null ? '' : text(ai.apiKey, 'settings.ai.apiKey', { max: 16384 });
  if (/[\r\n]/.test(apiKey)) throw new AppError('AI API key contains invalid characters', 'INVALID_ARGUMENT');
  const messages = normalizeMessages(messagesValue);
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, stream: false }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
  } catch (error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') throw new AppError('AI request timed out after 15 seconds', 'AI_TIMEOUT');
    throw new AppError(`AI request failed: ${safeError(error, [apiKey]).error}`, 'AI_REQUEST_FAILED');
  }
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* Best-effort response cleanup. */ }
    throw new AppError(`AI endpoint returned HTTP ${response.status}`, 'AI_HTTP_ERROR');
  }
  const raw = await readLimited(response, 4 * 1024 * 1024);
  let value;
  try { value = JSON.parse(raw); } catch { throw new AppError('AI endpoint returned invalid JSON', 'AI_INVALID_RESPONSE'); }
  const message = value?.choices?.[0]?.message;
  if (!message || typeof message !== 'object') throw new AppError('AI endpoint returned no assistant message', 'AI_INVALID_RESPONSE');
  let content = message.content;
  if (Array.isArray(content)) content = content.map((part) => typeof part?.text === 'string' ? part.text : '').join('');
  if (content === null || content === undefined) content = '';
  if (typeof content !== 'string') throw new AppError('AI endpoint returned an unsupported message format', 'AI_INVALID_RESPONSE');
  if (content.length > 1024 * 1024) throw new AppError('AI response content is too large', 'AI_RESPONSE_TOO_LARGE');
  return {
    reply: content,
    content,
    message: { role: 'assistant', content },
    ...(value.usage && typeof value.usage === 'object' ? { usage: value.usage } : {})
  };
}

module.exports = { aiChat, chatEndpoint, normalizeMessages };
