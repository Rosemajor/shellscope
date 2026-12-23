'use strict';

const { AppError, array, object, oneOf, safeError, text } = require('./common.cjs');

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 60000;

function chatEndpoint(baseUrl) {
  const base = text(baseUrl, 'settings.ai.baseUrl', { min: 0, max: 2048 }).trim().replace(/\/+$/, '');
  if (!base) throw new AppError('An AI base URL is required; no official endpoint is configured', 'AI_NOT_CONFIGURED');
  let url;
  try { url = new URL(base.endsWith('/chat/completions') ? base : `${base}/chat/completions`); } catch { throw new AppError('AI base URL is invalid', 'INVALID_AI_URL'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AppError('AI base URL must use http or https', 'INVALID_AI_URL');
  if (url.username || url.password || url.hash || url.search) throw new AppError('AI base URL must not contain credentials, a query, or a fragment', 'INVALID_AI_URL');
  return url;
}

function normalizeToolCalls(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  for (const [index, call] of value.slice(0, 32).entries()) {
    if (!call || typeof call !== 'object' || Array.isArray(call)) continue;
    const name = typeof call.function?.name === 'string' ? call.function.name.trim().slice(0, 128) : '';
    if (!name) continue;
    const id = typeof call.id === 'string' && call.id ? call.id.slice(0, 128) : `call_${Date.now()}_${index}`;
    let args = call.function?.arguments;
    if (args && typeof args === 'object') args = JSON.stringify(args);
    if (typeof args !== 'string') args = '{}';
    if (args.length > 256 * 1024) args = args.slice(0, 256 * 1024);
    result.push({ id, type: 'function', function: { name, arguments: args } });
  }
  return result;
}

function normalizeMessages(value) {
  const messages = array(value, 'messages', { min: 1, max: 200 });
  let bytes = 0;
  return messages.map((message, index) => {
    const item = object(message, `messages[${index}]`, 1024 * 1024);
    const role = oneOf(item.role, `messages[${index}].role`, ['system', 'developer', 'user', 'assistant', 'tool']);
    const toolCalls = role === 'assistant' ? normalizeToolCalls(item.tool_calls) : [];
    const content = item.content === undefined || item.content === null
      ? (toolCalls.length ? '' : (() => { throw new AppError(`messages[${index}].content must be a string`, 'INVALID_ARGUMENT'); })())
      : text(item.content, `messages[${index}].content`, { min: 0, max: 1024 * 1024 });
    bytes += Buffer.byteLength(content, 'utf8');
    if (bytes > 1024 * 1024) throw new AppError('AI messages exceed the 1 MiB limit', 'AI_REQUEST_TOO_LARGE');
    const result = { role, content: toolCalls.length && !content ? null : content };
    if (item.name !== undefined) result.name = text(item.name, `messages[${index}].name`, { min: 1, max: 128, allowEmpty: false });
    if (item.tool_call_id !== undefined) result.tool_call_id = text(item.tool_call_id, `messages[${index}].tool_call_id`, { min: 1, max: 256, allowEmpty: false });
    if (toolCalls.length) result.tool_calls = toolCalls;
    return result;
  });
}

function normalizeTools(value) {
  if (value === undefined || value === null) return [];
  const list = array(value, 'tools', { min: 0, max: 64 });
  return list.map((tool, index) => {
    const item = object(tool, `tools[${index}]`, 128 * 1024);
    if (item.type !== 'function') throw new AppError(`tools[${index}].type must be "function"`, 'INVALID_ARGUMENT');
    const fn = object(item.function, `tools[${index}].function`, 128 * 1024);
    const name = text(fn.name, `tools[${index}].function.name`, { min: 1, max: 64, allowEmpty: false });
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new AppError(`tools[${index}].function.name contains invalid characters`, 'INVALID_ARGUMENT');
    const description = text(fn.description || '', `tools[${index}].function.description`, { max: 4096 });
    const parameters = fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters) ? fn.parameters : { type: 'object', properties: {} };
    return { type: 'function', function: { name, description, parameters } };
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
        throw new AppError('AI response exceeded the size limit', 'AI_RESPONSE_TOO_LARGE');
      }
      result += decoder.decode(value, { stream: true });
    }
    result += decoder.decode();
    return result;
  } finally {
    reader.releaseLock();
  }
}

function extractApiError(raw) {
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    const message = parsed?.error?.message || parsed?.message || parsed?.error;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 300);
  } catch { /* Fall through to plain text. */ }
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function mapFetchError(error, timeoutMs, signal, apiKey) {
  if (signal?.aborted) return new AppError('AI request stopped', 'AI_ABORTED');
  if (error instanceof AppError) return error;
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
    return new AppError(`AI request timed out after ${Math.round(timeoutMs / 1000)} seconds`, 'AI_TIMEOUT');
  }
  return new AppError(`AI request failed: ${safeError(error, [apiKey]).error}`, 'AI_REQUEST_FAILED');
}

function contentToText(value) {
  if (Array.isArray(value)) return value.map((part) => typeof part?.text === 'string' ? part.text : '').join('');
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : '';
}

async function requestCompletion({ url, headers, body, timeoutMs, signal, onDelta, apiKey }) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      redirect: 'error',
      signal: combined
    });
  } catch (error) {
    throw mapFetchError(error, timeoutMs, signal, apiKey);
  }
  if (!response.ok) {
    let detail = '';
    try { detail = await readLimited(response, 64 * 1024); } catch { /* Best-effort error body. */ }
    const message = extractApiError(detail);
    throw new AppError(message ? `AI endpoint returned HTTP ${response.status}: ${message}` : `AI endpoint returned HTTP ${response.status}`, 'AI_HTTP_ERROR');
  }
  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  if (!onDelta || !contentType.includes('text/event-stream')) {
    let raw;
    try { raw = await readLimited(response, MAX_RESPONSE_BYTES); }
    catch (error) { throw mapFetchError(error, timeoutMs, signal, apiKey); }
    let value;
    try { value = JSON.parse(raw); } catch { throw new AppError('AI endpoint returned invalid JSON', 'AI_INVALID_RESPONSE'); }
    if (value?.error) throw new AppError(`AI endpoint error: ${value.error.message || JSON.stringify(value.error).slice(0, 300)}`, 'AI_HTTP_ERROR');
    const message = value?.choices?.[0]?.message;
    if (!message || typeof message !== 'object') throw new AppError('AI endpoint returned no assistant message', 'AI_INVALID_RESPONSE');
    let content;
    if (Array.isArray(message.content)) content = contentToText(message.content);
    else if (message.content === null || message.content === undefined) content = '';
    else if (typeof message.content === 'string') content = message.content;
    else throw new AppError('AI endpoint returned an unsupported message format', 'AI_INVALID_RESPONSE');
    if (content.length > 1024 * 1024) throw new AppError('AI response content is too large', 'AI_RESPONSE_TOO_LARGE');
    const toolCalls = normalizeToolCalls(message.tool_calls);
    if (content && onDelta) onDelta(content);
    return { content, toolCalls, usage: value.usage && typeof value.usage === 'object' ? value.usage : null };
  }
  const reader = response.body?.getReader();
  if (!reader) throw new AppError('AI endpoint returned an empty stream', 'AI_INVALID_RESPONSE');
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let size = 0;
  let usage = null;
  let streamError = null;
  const toolCalls = new Map();
  const handlePayload = (data) => {
    if (!data || data === '[DONE]' || streamError) return;
    let parsed;
    try { parsed = JSON.parse(data); } catch { return; }
    if (parsed?.error) {
      streamError = new AppError(`AI endpoint error: ${parsed.error.message || JSON.stringify(parsed.error).slice(0, 300)}`, 'AI_HTTP_ERROR');
      return;
    }
    if (parsed?.usage && typeof parsed.usage === 'object') usage = parsed.usage;
    const choice = parsed?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || choice.message;
    if (!delta || typeof delta !== 'object') return;
    const piece = contentToText(delta.content);
    if (piece) {
      content += piece;
      if (content.length > 1024 * 1024) { streamError = new AppError('AI response content is too large', 'AI_RESPONSE_TOO_LARGE'); return; }
      try { onDelta(piece); } catch { /* Listener failures must not break the stream. */ }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (!part || typeof part !== 'object') continue;
        const index = Number.isInteger(part.index) ? part.index : 0;
        const current = toolCalls.get(index) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (typeof part.id === 'string' && part.id) current.id = part.id.slice(0, 128);
        if (typeof part.function?.name === 'string') current.function.name = (current.function.name + part.function.name).slice(0, 128);
        if (typeof part.function?.arguments === 'string') {
          current.function.arguments += part.function.arguments;
          if (current.function.arguments.length > 256 * 1024) current.function.arguments = current.function.arguments.slice(0, 256 * 1024);
        }
        toolCalls.set(index, current);
      }
    }
  };
  const processLines = () => {
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.startsWith('data:')) continue;
      handlePayload(line.slice(5).trim());
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_STREAM_BYTES) {
        try { await reader.cancel(); } catch { /* Best-effort stream cleanup. */ }
        throw new AppError('AI response exceeded the 8 MiB limit', 'AI_RESPONSE_TOO_LARGE');
      }
      buffer += decoder.decode(value, { stream: true });
      processLines();
      if (streamError) break;
    }
    buffer += decoder.decode();
    if (buffer && !buffer.endsWith('\n')) buffer += '\n';
    processLines();
  } catch (error) {
    throw mapFetchError(error, timeoutMs, signal, apiKey);
  } finally {
    try { reader.releaseLock(); } catch { /* Stream may already be closed. */ }
  }
  if (streamError) throw streamError;
  const calls = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call).filter((call) => call.function.name);
  return { content, toolCalls: normalizeToolCalls(calls), usage };
}

async function aiChat(messagesValue, settingsValue, optionsValue = {}) {
  const settings = object(settingsValue, 'settings', 128 * 1024);
  const ai = object(settings.ai, 'settings.ai', 64 * 1024);
  const url = chatEndpoint(ai.baseUrl);
  const model = text(ai.model || '', 'settings.ai.model', { max: 256 });
  const apiKey = ai.apiKey === undefined || ai.apiKey === null ? '' : text(ai.apiKey, 'settings.ai.apiKey', { max: 16384 });
  if (/[\r\n]/.test(apiKey)) throw new AppError('AI API key contains invalid characters', 'INVALID_ARGUMENT');
  const temperature = typeof ai.temperature === 'number' && Number.isFinite(ai.temperature) ? Math.max(0, Math.min(2, ai.temperature)) : 0.3;
  const options = optionsValue && typeof optionsValue === 'object' && !Array.isArray(optionsValue) ? optionsValue : {};
  const tools = normalizeTools(options.tools);
  const toolRunner = typeof options.toolRunner === 'function' ? options.toolRunner : null;
  if (tools.length && !toolRunner) throw new AppError('Tool definitions require a tool runner', 'INVALID_ARGUMENT');
  const onDelta = typeof options.onDelta === 'function' ? options.onDelta : null;
  const onTool = typeof options.onTool === 'function' ? options.onTool : null;
  const signal = options.signal && typeof options.signal.aborted === 'boolean' ? options.signal : undefined;
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(1000, Math.min(300000, Math.round(options.timeoutMs))) : DEFAULT_TIMEOUT_MS;
  const maxRounds = Number.isInteger(options.maxRounds) ? Math.max(1, Math.min(10, options.maxRounds)) : 4;
  const history = normalizeMessages(messagesValue);
  const headers = { 'Content-Type': 'application/json', Accept: onDelta ? 'text/event-stream, application/json' : 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const steps = [];
  let lastUsage = null;
  let combinedContent = '';
  let pendingSeparator = false;
  const emit = onDelta ? (piece) => {
    if (!piece) return;
    if (pendingSeparator) { pendingSeparator = false; onDelta('\n\n'); }
    onDelta(piece);
  } : null;
  for (let round = 0; round < maxRounds; round += 1) {
    if (signal?.aborted) throw new AppError('AI request stopped', 'AI_ABORTED');
    const body = { model, messages: history, stream: Boolean(onDelta), temperature };
    if (tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const reply = await requestCompletion({ url, headers, body, timeoutMs, signal, onDelta: emit, apiKey });
    if (reply.usage) lastUsage = reply.usage;
    const roundContent = reply.content || '';
    if (roundContent) combinedContent = combinedContent ? `${combinedContent}\n\n${roundContent}` : roundContent;
    const toolCalls = reply.toolCalls || [];
    if (!toolCalls.length || !toolRunner) {
      if (combinedContent.length > 1024 * 1024) throw new AppError('AI response content is too large', 'AI_RESPONSE_TOO_LARGE');
      return {
        reply: combinedContent,
        content: combinedContent,
        message: { role: 'assistant', content: combinedContent },
        steps,
        ...(lastUsage ? { usage: lastUsage } : {})
      };
    }
    history.push({ role: 'assistant', content: roundContent ? roundContent : null, tool_calls: toolCalls });
    for (const call of toolCalls) {
      const started = Date.now();
      const rawArguments = call.function.arguments || '{}';
      let args = {};
      let argumentError = '';
      try {
        const parsed = rawArguments.trim() ? JSON.parse(rawArguments) : {};
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
        else argumentError = 'Tool arguments must be a JSON object';
      } catch { argumentError = 'Tool arguments are not valid JSON'; }
      if (onTool) { try { onTool({ phase: 'start', id: call.id, name: call.function.name, arguments: args, rawArguments }); } catch { /* ignore listener errors */ } }
      let resultText;
      let failed = false;
      if (argumentError) {
        resultText = `Error: ${argumentError}`;
        failed = true;
      } else {
        try {
          const value = await toolRunner(call.function.name, args, { id: call.id });
          resultText = typeof value === 'string' ? value : JSON.stringify(value ?? null);
          if (resultText === undefined) resultText = '';
        } catch (error) {
          resultText = `Error: ${error?.message || String(error)}`;
          failed = true;
        }
      }
      if (resultText.length > 64000) resultText = `${resultText.slice(0, 64000)}\n...[truncated]`;
      const step = {
        id: call.id,
        name: call.function.name,
        arguments: args,
        ...(argumentError ? { rawArguments } : {}),
        result: resultText,
        error: failed,
        durationMs: Date.now() - started
      };
      steps.push(step);
      if (onTool) { try { onTool({ phase: 'end', ...step }); } catch { /* ignore listener errors */ } }
      history.push({ role: 'tool', tool_call_id: call.id, content: resultText });
    }
    if (roundContent) pendingSeparator = true;
    if (signal?.aborted) throw new AppError('AI request stopped', 'AI_ABORTED');
  }
  const limitMessage = '已达到最大工具调用轮数，已停止继续调用工具。请缩小问题范围后重试。';
  const content = combinedContent ? `${combinedContent}\n\n${limitMessage}` : limitMessage;
  return {
    reply: content,
    content,
    message: { role: 'assistant', content },
    steps,
    truncated: true,
    ...(lastUsage ? { usage: lastUsage } : {})
  };
}

module.exports = { aiChat, chatEndpoint, normalizeMessages };
