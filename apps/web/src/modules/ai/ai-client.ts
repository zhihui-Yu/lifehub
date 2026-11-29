/**
 * AI 分析层直连客户端（OpenAI 兼容接口 & Ollama 本地模型接口，模块 E：E-03 / E-04 / E-05 / X-12 / X-13）。
 *
 * 架构位置：apps/web 的「AI 分析模块」网络适配层（位于 `apps/web/src/modules/ai/`，严禁进入 `packages/core`）。
 *
 * 职责：
 * 1. 读取 `AiStorageService` 中的配置与 AES-GCM 解密后的 API Key，在浏览器端直连用户配置的模型端点；
 * 2. 对外发请求体计算 SHA-256 十六进制摘要 `payloadDigest`；
 * 3. 无论成功或失败均向 `AiStorageService` 写入仅含指标与摘要的 `AIAnalysisRequestRecord`（严禁落盘明文 Prompt 或回复）。
 */
import { LifeHubError } from '@lifehub/core';
import {
  AiStorageService,
  computePayloadSha256Hex,
  DEFAULT_DEEPSEEK_MODEL,
  type AIAnalysisRequestRecord,
  type AiTokenUsage,
} from './ai-storage';
import {
  buildLifeReviewPrompt,
  generateLocalChatReply,
  generateLocalSmartSummary,
  PROMPT_TEMPLATE_ID,
  type AiChatMessage,
  type AiPromptContext,
  type BuiltAiPrompt,
} from './prompt-builder';

/**
 * AI 分析执行结果（返回给当前页面会话展示，明文回复不持久化到数据库）。
 */
export interface AiAnalysisExecutionResult {
  /** 模型或本地引擎生成的复盘文本（仅保存在当前组件内存状态）。 */
  replyText: string;
  /** 已持久化到 `aiAnalysisRequests` 表的純指标审计记录。 */
  auditRecord: AIAnalysisRequestRecord;
}

/**
 * 远程 AI 调用可选参数。
 */
export interface RemoteAiClientOptions {
  /** 存储服务实例。 */
  storage?: AiStorageService;
  /** 自定义 fetch 实现（便于单测注入）。 */
  fetchFn?: typeof fetch;
  /** 请求超时毫秒数（默认 30000ms）。 */
  timeoutMs?: number;
  /** 模块标识（默认 'life-review'）。 */
  moduleName?: string;
  /** 多轮对话历史消息（可选，追加在脱敏上下文之后）。 */
  chatHistory?: readonly AiChatMessage[];
  /** 流式增量回调：模型边思考边生成时实时回调当前完整渲染文本（含 `💭 【正在深度思考…】` 或已生成正文）。 */
  onStreamUpdate?: (partialReplyText: string) => void;
}

/**
 * 生成审计记录唯一 ID。
 *
 * @returns 字符串 ID
 */
function generateAuditId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ai-req-${crypto.randomUUID()}`;
  }
  return `ai-req-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * 组装远程请求的 URL 与请求体。
 *
 * @param provider 提供方类型
 * @param baseUrl 基础 URL
 * @param model 模型名称
 * @param prompt 已组装的脱敏 Prompt
 * @returns 请求目标 endpoint 与序列化 JSON 请求体
 */
function buildProviderRequestPayload(
  provider: 'deepseek' | 'openai-compatible' | 'ollama',
  baseUrl: string,
  model: string,
  prompt: BuiltAiPrompt,
  chatHistory?: readonly AiChatMessage[],
  thinkingEnabled?: boolean,
  enableStream = false,
): { endpoint: string; bodyJson: string } {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
  const messages: Array<{ role: string; content: string }> = [
    { role: 'system', content: prompt.systemPrompt },
    { role: 'user', content: prompt.userPrompt },
  ];
  if (chatHistory && chatHistory.length > 0) {
    const nonContextMessages = chatHistory.filter((m) => !m.isSystemPromptContext);
    if (nonContextMessages.length > 0) {
      // 当用户在对话窗口发起具体提问时，将首条 userPrompt 末尾的「输出完整复盘报告」替换为「基于上方数据直接回答提问并给出具体落地方法」
      const baseDataContext = prompt.userPrompt.replace(
        /\n\n请按【输出结构与深度规范】输出复盘[^\n]*$/,
        '',
      );
      messages[1] = {
        role: 'user',
        content: `${baseDataContext}\n\n（以上为当前维度的全量脱敏背景数据。请据此精炼回答下方提问：零寒暄套话，先给数据支撑的核心判断，再给出 2~3 个具体可操作的落地方法步骤与突发兜底方案，控制在 220~400 字。）`,
      };
      for (const msg of nonContextMessages) {
        const lastMsg = messages[messages.length - 1];
        if (lastMsg && lastMsg.role === msg.role) {
          lastMsg.content = `${lastMsg.content}\n\n【用户提问】${msg.content}`;
        } else {
          messages.push({ role: msg.role, content: msg.content });
        }
      }
    }
  }

  if (provider === 'ollama') {
    const endpoint = normalizedBase.endsWith('/api/chat')
      ? normalizedBase
      : `${normalizedBase}/api/chat`;
    const bodyJson = JSON.stringify({
      model,
      messages,
      stream: enableStream,
    });
    return { endpoint, bodyJson };
  }

  const endpoint = normalizedBase.endsWith('/chat/completions')
    ? normalizedBase
    : `${normalizedBase}/chat/completions`;
  const modelLower = model.toLowerCase();
  const isDeepSeek = provider === 'deepseek' || modelLower.startsWith('deepseek-');
  const isClassicDeepSeekV3OrR1 =
    modelLower === 'deepseek-chat' || modelLower === 'deepseek-reasoner';
  const useThinking = Boolean(thinkingEnabled) || modelLower.includes('reasoner');
  const payloadObj: Record<string, unknown> = {
    model,
    messages,
    stream: enableStream,
  };
  if (enableStream) {
    payloadObj['stream_options'] = { include_usage: true };
  }
  if (isDeepSeek && !isClassicDeepSeekV3OrR1) {
    payloadObj['thinking'] = { type: useThinking ? 'enabled' : 'disabled' };
  }
  if (!useThinking) {
    payloadObj['temperature'] = 0.3;
  }
  const bodyJson = JSON.stringify(payloadObj);
  return { endpoint, bodyJson };
}

/**
 * 统一合并思考链（`reasoning_content` 或 `<think>...</think>` 标签）与正式回复文本。
 */
export function formatThinkingAndContentReply(
  rawReasoning: string,
  rawContent: string,
  isStreaming: boolean,
): string {
  let effectiveReasoning = rawReasoning;
  let effectiveContent = rawContent;

  // 兼容 Ollama / 第三方网关将推理过程包裹在正文开头的 `<think>...</think>` 中
  if (!effectiveReasoning) {
    const trimmedStart = effectiveContent.trimStart();
    if (trimmedStart.startsWith('<think>')) {
      const afterOpen = trimmedStart.slice('<think>'.length);
      const closeIdx = afterOpen.indexOf('</think>');
      if (closeIdx >= 0) {
        effectiveReasoning = afterOpen.slice(0, closeIdx);
        effectiveContent = afterOpen.slice(closeIdx + '</think>'.length);
      } else {
        effectiveReasoning = afterOpen;
        effectiveContent = '';
      }
    }
  }

  const hasReasoning = effectiveReasoning.trim().length > 0;
  const hasContent = effectiveContent.trim().length > 0;

  if (hasReasoning) {
    if (isStreaming && !hasContent) {
      return `💭 【正在深度思考…】\n${effectiveReasoning.trimStart()}\n\n---\n\n`;
    }
    return `💭 【深度思考过程】\n${effectiveReasoning.trim()}\n\n---\n\n${effectiveContent.trimStart()}`;
  }

  return isStreaming ? effectiveContent : effectiveContent.trim();
}

/**
 * 增量消费 SSE（DeepSeek / OpenAI）或 NDJSON（Ollama）流式响应，实时回调思考链与正文。
 */
async function consumeStreamingProviderResponse(
  response: Response,
  onStreamUpdate?: (partialReplyText: string) => void,
): Promise<{
  replyText: string;
  tokenUsage: AiTokenUsage;
}> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const rawJson: unknown = await response.json();
    return parseProviderResponse(rawJson);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let lineBuffer = '';
  const allRawChunks: string[] = [];

  let reasoningAcc = '';
  let contentAcc = '';
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let parsedAnyStreamEvent = false;

  const emitProgress = (isDone = false): void => {
    if (!onStreamUpdate) return;
    const formatted = formatThinkingAndContentReply(reasoningAcc, contentAcc, !isDone);
    if (formatted.length > 0) {
      onStreamUpdate(formatted);
    }
  };

  const processSingleLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith(':')) {
      return false;
    }

    if (trimmed.startsWith('data:')) {
      const dataStr = trimmed.slice(5).trim();
      if (dataStr === '[DONE]') {
        return true;
      }
      try {
        const parsed = JSON.parse(dataStr) as Record<string, unknown>;
        parsedAnyStreamEvent = true;
        const usage = parsed['usage'] as Record<string, unknown> | undefined;
        if (usage) {
          if (typeof usage['prompt_tokens'] === 'number') promptTokens = usage['prompt_tokens'];
          if (typeof usage['completion_tokens'] === 'number') {
            completionTokens = usage['completion_tokens'];
          }
          if (typeof usage['total_tokens'] === 'number') totalTokens = usage['total_tokens'];
        }
        const choices = parsed['choices'];
        if (Array.isArray(choices) && choices.length > 0) {
          const first = choices[0] as Record<string, unknown> | undefined;
          const delta = (first?.['delta'] ?? first?.['message']) as
            | Record<string, unknown>
            | undefined;
          if (delta) {
            const rChunk =
              typeof delta['reasoning_content'] === 'string'
                ? delta['reasoning_content']
                : typeof delta['reasoning'] === 'string'
                  ? delta['reasoning']
                  : '';
            const cChunk = typeof delta['content'] === 'string' ? delta['content'] : '';
            if (rChunk) reasoningAcc += rChunk;
            if (cChunk) contentAcc += cChunk;
            if (rChunk || cChunk) {
              emitProgress(false);
            }
          }
        }
      } catch {
        // 忽略半截非标准片段
      }
      return false;
    }

    // 兼容 Ollama NDJSON 行流（`{"message":{"thinking":"...","content":"..."},"done":false}`）
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        // 若网关忽略了 stream:true 返回单包完整 OpenAI JSON，留给下方完整 JSON 兜底分支解析
        if (Array.isArray(parsed['choices'])) {
          return false;
        }
        const ollamaMsg = parsed['message'] as Record<string, unknown> | undefined;
        if (ollamaMsg || typeof parsed['response'] === 'string' || typeof parsed['done'] === 'boolean') {
          parsedAnyStreamEvent = true;
          const rChunk =
            typeof ollamaMsg?.['thinking'] === 'string'
              ? ollamaMsg['thinking']
              : typeof ollamaMsg?.['reasoning_content'] === 'string'
                ? ollamaMsg['reasoning_content']
                : '';
          const cChunk =
            typeof ollamaMsg?.['content'] === 'string'
              ? ollamaMsg['content']
              : typeof parsed['response'] === 'string'
                ? parsed['response']
                : '';
          if (rChunk) reasoningAcc += rChunk;
          if (cChunk) contentAcc += cChunk;
          if (typeof parsed['prompt_eval_count'] === 'number') {
            promptTokens = parsed['prompt_eval_count'] as number;
          }
          if (typeof parsed['eval_count'] === 'number') {
            completionTokens = parsed['eval_count'] as number;
          }
          if (rChunk || cChunk) {
            emitProgress(false);
          }
          if (parsed['done'] === true) {
            return true;
          }
        }
      } catch {
        // 非完整单行 JSON，交由收尾整体 JSON 兜底处理
      }
    }
    return false;
  };

  try {
    let streamDone = false;
    while (!streamDone) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const chunkText = decoder.decode(value, { stream: true });
      allRawChunks.push(chunkText);
      lineBuffer += chunkText;
      let newlineIdx = lineBuffer.indexOf('\n');
      while (newlineIdx >= 0) {
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        if (processSingleLine(line)) {
          streamDone = true;
          break;
        }
        newlineIdx = lineBuffer.indexOf('\n');
      }
    }
    const tail = decoder.decode();
    if (tail) {
      allRawChunks.push(tail);
      lineBuffer += tail;
    }
    if (lineBuffer.trim()) {
      processSingleLine(lineBuffer);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 忽略释放异常
    }
  }

  // 若服务端忽略了 stream:true 直接返回整段标准 JSON，无缝回退整包解析
  if (!parsedAnyStreamEvent) {
    try {
      const fullRawText = allRawChunks.join('').trim();
      if (fullRawText) {
        const parsedJson = JSON.parse(fullRawText) as unknown;
        const singleRes = parseProviderResponse(parsedJson);
        onStreamUpdate?.(singleRes.replyText);
        return singleRes;
      }
    } catch {
      // 继续走下方汇总输出
    }
  }

  const finalReply = formatThinkingAndContentReply(reasoningAcc, contentAcc, false);
  if (finalReply) {
    onStreamUpdate?.(finalReply);
  }
  const resolvedTotal = totalTokens > 0 ? totalTokens : promptTokens + completionTokens;
  return {
    replyText: finalReply.trim() || '（模型未返回有效文本内容）',
    tokenUsage: {
      promptTokens,
      completionTokens,
      totalTokens: resolvedTotal,
    },
  };
}

/**
 * 从 OpenAI 兼容响应或 Ollama 响应中解析回复文本与 Token 用量。
 *
 * @param rawResponse 响应 JSON 对象
 * @returns 回复文本与 Token 用量
 */
function parseProviderResponse(rawResponse: unknown): {
  replyText: string;
  tokenUsage: AiTokenUsage;
} {
  const data = (rawResponse ?? {}) as Record<string, unknown>;

  // OpenAI / DeepSeek 兼容格式：choices[0].message.content（及 deepseek-reasoner 的 reasoning_content）
  let rawContent = '';
  let rawReasoning = '';
  const choices = data['choices'];
  if (Array.isArray(choices) && choices.length > 0) {
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    const message = firstChoice?.['message'] as Record<string, unknown> | undefined;
    rawContent = typeof message?.['content'] === 'string' ? message['content'] : '';
    rawReasoning =
      typeof message?.['reasoning_content'] === 'string' ? message['reasoning_content'] : '';
  }

  // Ollama 格式：message.content / thinking 或 response
  if (!rawContent && !rawReasoning) {
    const ollamaMsg = data['message'] as Record<string, unknown> | undefined;
    if (typeof ollamaMsg?.['thinking'] === 'string') {
      rawReasoning = ollamaMsg['thinking'];
    }
    if (typeof ollamaMsg?.['content'] === 'string') {
      rawContent = ollamaMsg['content'];
    } else if (typeof data['response'] === 'string') {
      rawContent = data['response'];
    }
  }

  const replyText = formatThinkingAndContentReply(rawReasoning, rawContent, false);

  const usage = data['usage'] as Record<string, unknown> | undefined;
  const promptTokens =
    typeof usage?.['prompt_tokens'] === 'number'
      ? usage['prompt_tokens']
      : typeof data['prompt_eval_count'] === 'number'
        ? (data['prompt_eval_count'] as number)
        : 0;
  const completionTokens =
    typeof usage?.['completion_tokens'] === 'number'
      ? usage['completion_tokens']
      : typeof data['eval_count'] === 'number'
        ? (data['eval_count'] as number)
        : 0;
  const totalTokens =
    typeof usage?.['total_tokens'] === 'number'
      ? usage['total_tokens']
      : promptTokens + completionTokens;

  return {
    replyText: replyText.trim() || '（模型未返回有效文本内容）',
    tokenUsage: {
      promptTokens,
      completionTokens,
      totalTokens,
    },
  };
}

interface AndroidAiHttpBridge {
  startCloudHttpRequest?: (
    requestId: string,
    targetUrl: string,
    method: string,
    headersJson: string,
    bodyText: string,
  ) => void;
  takeCloudHttpResponse?: (requestId: string) => string;
}

let androidAiReqSeq = 0;

async function sendViaAndroidNativeBridge(
  bridge: Required<Pick<AndroidAiHttpBridge, 'startCloudHttpRequest' | 'takeCloudHttpResponse'>>,
  endpoint: string,
  headers: Record<string, string>,
  bodyJson: string,
): Promise<Response> {
  androidAiReqSeq += 1;
  const reqId = `lh-ai-${Date.now()}-${androidAiReqSeq}`;
  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('lifehub:android-http-done', onDone as EventListener);
      }
      clearTimeout(timer);
      fn();
    };
    const onDone = (evt: Event): void => {
      const detail = (evt as CustomEvent<{ requestId?: string }>).detail;
      if (!detail || detail.requestId !== reqId) return;
      finish(() => {
        try {
          const raw = bridge.takeCloudHttpResponse(reqId);
          const parsed = JSON.parse(raw || '{}') as { status?: number; body?: string };
          const status = typeof parsed.status === 'number' ? parsed.status : 502;
          const body = typeof parsed.body === 'string' ? parsed.body : '';
          resolve(new Response(body, { status, headers: { 'Content-Type': 'application/json' } }));
        } catch (err) {
          reject(err);
        }
      });
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error('Android 原生 AI 请求超时')));
    }, 60000);
    if (typeof window !== 'undefined') {
      window.addEventListener('lifehub:android-http-done', onDone as EventListener);
    }
    try {
      bridge.startCloudHttpRequest(reqId, endpoint, 'POST', JSON.stringify(headers), bodyJson);
    } catch (err) {
      finish(() => reject(err));
    }
  });
}

/**
 * 发送远程 AI HTTP 请求；在 Windows 桌面端或 Android 手机端若遇到 WebView CORS / 局域网拦截，自动回退至宿主原生代理。
 */
async function sendHttpWithDesktopFallback(
  fetchImpl: typeof fetch,
  endpoint: string,
  headers: Record<string, string>,
  bodyJson: string,
): Promise<Response> {
  try {
    return await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: bodyJson,
    });
  } catch (primaryErr) {
    if (fetchImpl === globalThis.fetch) {
      const androidBridge = (globalThis as { LifeHubAndroid?: AndroidAiHttpBridge }).LifeHubAndroid;
      if (
        androidBridge &&
        typeof androidBridge.startCloudHttpRequest === 'function' &&
        typeof androidBridge.takeCloudHttpResponse === 'function'
      ) {
        return sendViaAndroidNativeBridge(
          {
            startCloudHttpRequest: androidBridge.startCloudHttpRequest.bind(androidBridge),
            takeCloudHttpResponse: androidBridge.takeCloudHttpResponse.bind(androidBridge),
          },
          endpoint,
          headers,
          bodyJson,
        );
      }

      const isDesktop =
        typeof window !== 'undefined' &&
        (window as unknown as Record<string, unknown>)['__LIFEHUB_DESKTOP__'] === true;
      if (isDesktop) {
        const proxyResp = await fetchImpl('/__lifehub_desktop__/ai-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: endpoint,
            authHeader: headers['Authorization'] ?? '',
            bodyJson,
          }),
        });
        return proxyResp;
      }
    }
    throw primaryErr;
  }
}

/**
 * 当部分第三方中转网关在流式 SSE 下省略 usage 字段时，按中英文字符密度估算近似 Token 数兜底。
 */
function estimateApproxTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.65 + other * 0.28));
}

/**
 * 提取非 2xx 响应中的可读错误详情。
 */
async function extractErrorDetail(response: Response): Promise<string> {
  try {
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (!text) return '';
      try {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        const errObj = parsed['error'] as Record<string, unknown> | string | undefined;
        if (typeof errObj === 'string') return errObj;
        if (errObj && typeof errObj === 'object' && typeof errObj['message'] === 'string') {
          return errObj['message'];
        }
        if (typeof parsed['message'] === 'string') return parsed['message'];
      } catch {
        return text.slice(0, 180);
      }
    }
  } catch {
    // 忽略读取异常
  }
  return '';
}

/**
 * 调用远程 AI 模型（OpenAI 兼容或 Ollama）执行脱敏生活复盘分析，并记录纯指标审计日志（E-03 / E-04 / E-05 / X-13）。
 *
 * @param prompt 已脱敏构造的 `BuiltAiPrompt`
 * @param options 可选客户端依赖与超时配置
 * @returns 包含模型回复文本与纯指标审计记录的结果
 * @throws {LifeHubError} 当缺少必要配置、网络失败或 HTTP 状态非 2xx 时抛出异常（同时仍写入失败指标记录）
 */
export async function executeRemoteAiAnalysis(
  prompt: BuiltAiPrompt,
  options: RemoteAiClientOptions = {},
): Promise<AiAnalysisExecutionResult> {
  const storage = options.storage ?? new AiStorageService();
  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  const moduleName = options.moduleName ?? 'life-review';

  let config = await storage.getConfigRecord();
  const apiKey = await storage.getDecryptedApiKey();

  if ((config.provider === 'openai-compatible' || config.provider === 'deepseek') && !apiKey) {
    throw new LifeHubError(
      'LIFEHUB_E_VALIDATION',
      'DeepSeek / OpenAI 兼容接口需要先配置并加密保存 API Key；若无需联网，可使用「本地智能总结」或切换至 Ollama 本地模型。',
    );
  }

  const enableStream = Boolean(options.onStreamUpdate);
  let { endpoint, bodyJson } = buildProviderRequestPayload(
    config.provider,
    config.baseUrl,
    config.model,
    prompt,
    options.chatHistory,
    config.thinkingEnabled,
    enableStream,
  );
  let payloadDigest = await computePayloadSha256Hex(bodyJson);
  const startedAtMs = Date.now();
  const nowIso = new Date().toISOString();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }

  const isUntouchedLegacyOpenAiDefault =
    !options.fetchFn &&
    config.provider === 'openai-compatible' &&
    config.baseUrl === 'https://api.openai.com/v1' &&
    config.model === 'gpt-4o-mini' &&
    Boolean(apiKey);

  try {
    let response: Response;
    try {
      response = await sendHttpWithDesktopFallback(fetchImpl, endpoint, headers, bodyJson);
    } catch (firstNetErr) {
      if (isUntouchedLegacyOpenAiDefault) {
        // 用户可能直接填入了 DeepSeek Key 但未切换下拉框，自动尝试 DeepSeek 官方端点
        const dsPayload = buildProviderRequestPayload(
          'deepseek',
          'https://api.deepseek.com',
          DEFAULT_DEEPSEEK_MODEL,
          prompt,
          options.chatHistory,
          false,
          enableStream,
        );
        response = await sendHttpWithDesktopFallback(
          fetchImpl,
          dsPayload.endpoint,
          headers,
          dsPayload.bodyJson,
        );
        if (response.ok) {
          config = await storage.saveConfig({
            provider: 'deepseek',
            baseUrl: 'https://api.deepseek.com',
            model: DEFAULT_DEEPSEEK_MODEL,
            thinkingEnabled: false,
          });
          endpoint = dsPayload.endpoint;
          bodyJson = dsPayload.bodyJson;
          payloadDigest = await computePayloadSha256Hex(bodyJson);
        }
      } else {
        throw firstNetErr;
      }
    }

    if (!response.ok && isUntouchedLegacyOpenAiDefault && (response.status === 401 || response.status === 404)) {
      const dsPayload = buildProviderRequestPayload(
        'deepseek',
        'https://api.deepseek.com',
        DEFAULT_DEEPSEEK_MODEL,
        prompt,
        options.chatHistory,
        false,
        enableStream,
      );
      const dsResp = await sendHttpWithDesktopFallback(
        fetchImpl,
        dsPayload.endpoint,
        headers,
        dsPayload.bodyJson,
      );
      if (dsResp.ok) {
        response = dsResp;
        config = await storage.saveConfig({
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          model: DEFAULT_DEEPSEEK_MODEL,
          thinkingEnabled: false,
        });
        endpoint = dsPayload.endpoint;
        bodyJson = dsPayload.bodyJson;
        payloadDigest = await computePayloadSha256Hex(bodyJson);
      }
    }

    // DeepSeek 模型别名自适应回退：若网关尚未映射 deepseek-flash / deepseek-v4-pro 而返回 400/404 Model Not Exist，自动无缝回退至 deepseek-chat / deepseek-reasoner
    if (
      !response.ok &&
      !options.fetchFn &&
      config.provider === 'deepseek' &&
      (response.status === 400 || response.status === 404) &&
      (config.model === 'deepseek-flash' || config.model === 'deepseek-v4-pro')
    ) {
      const fallbackModel = config.thinkingEnabled ? 'deepseek-reasoner' : 'deepseek-chat';
      const fallbackPayload = buildProviderRequestPayload(
        'deepseek',
        config.baseUrl,
        fallbackModel,
        prompt,
        options.chatHistory,
        config.thinkingEnabled,
        enableStream,
      );
      const fallbackResp = await sendHttpWithDesktopFallback(
        fetchImpl,
        fallbackPayload.endpoint,
        headers,
        fallbackPayload.bodyJson,
      );
      if (fallbackResp.ok) {
        response = fallbackResp;
        endpoint = fallbackPayload.endpoint;
        bodyJson = fallbackPayload.bodyJson;
        payloadDigest = await computePayloadSha256Hex(bodyJson);
      }
    }

    const latencyMs = Math.max(1, Date.now() - startedAtMs);
    if (!response.ok) {
      const errorDetail = await extractErrorDetail(response);
      const errorCode = `HTTP_${response.status}`;
      const failedRecord: AIAnalysisRequestRecord = {
        id: generateAuditId(),
        at: nowIso,
        createdAt: nowIso,
        module: moduleName,
        provider: config.provider,
        model: config.model,
        promptTemplateId: prompt.promptTemplateId,
        payloadDigest,
        status: 'error',
        success: false,
        latencyMs,
        tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
        tokensUsed: 0,
        errorCode,
      };
      await storage.saveRequestAudit(failedRecord);
      throw new LifeHubError(
        'LIFEHUB_E_STORAGE',
        `AI 模型接口返回错误状态码：${response.status}${errorDetail ? `（${errorDetail}）` : ''}`,
      );
    }

    const parsedResp = enableStream
      ? await consumeStreamingProviderResponse(response, options.onStreamUpdate)
      : parseProviderResponse(await response.json());
    const replyText = parsedResp.replyText;
    let tokenUsage = parsedResp.tokenUsage;
    if (tokenUsage.totalTokens <= 0 && replyText.trim().length > 0) {
      const estPrompt = estimateApproxTokens(bodyJson);
      const estCompletion = estimateApproxTokens(replyText);
      tokenUsage = {
        promptTokens: estPrompt,
        completionTokens: estCompletion,
        totalTokens: estPrompt + estCompletion,
      };
    }

    const successRecord: AIAnalysisRequestRecord = {
      id: generateAuditId(),
      at: nowIso,
      createdAt: nowIso,
      module: moduleName,
      provider: config.provider,
      model: config.model,
      promptTemplateId: prompt.promptTemplateId,
      payloadDigest,
      status: 'success',
      success: true,
      latencyMs,
      tokenUsage,
      tokensUsed: tokenUsage.totalTokens,
    };
    await storage.saveRequestAudit(successRecord);

    return {
      replyText,
      auditRecord: successRecord,
    };
  } catch (err) {
    if (err instanceof LifeHubError) {
      throw err;
    }
    const latencyMs = Math.max(1, Date.now() - startedAtMs);
    const networkErrRecord: AIAnalysisRequestRecord = {
      id: generateAuditId(),
      at: nowIso,
      createdAt: nowIso,
      module: moduleName,
      provider: config.provider,
      model: config.model,
      promptTemplateId: prompt.promptTemplateId,
      payloadDigest,
      status: 'error',
      success: false,
      latencyMs,
      tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      tokensUsed: 0,
      errorCode: 'NETWORK_ERROR',
    };
    await storage.saveRequestAudit(networkErrRecord);
    const reason = err instanceof Error && err.message ? `：${err.message}` : '';
    throw new LifeHubError(
      'LIFEHUB_E_STORAGE',
      `连接 AI 模型端点失败（${config.baseUrl}${reason}），请检查 API 配置、网络或切换使用本地智能总结。`,
      { cause: err },
    );
  }
}

/**
 * 执行零网络本地离线智能总结，并写入一条 `provider: 'local'` 的纯指标审计记录（E-02 / E-04）。
 *
 * @param context 脱敏聚合上下文
 * @param options 可选存储服务依赖
 * @returns 包含本地复盘报告与审计记录的结果
 * @throws 无
 */
export async function executeLocalSmartAnalysis(
  context: AiPromptContext,
  options: { storage?: AiStorageService; moduleName?: string } = {},
): Promise<AiAnalysisExecutionResult> {
  const storage = options.storage ?? new AiStorageService();
  const moduleName = options.moduleName ?? 'life-review';
  const startedAtMs = Date.now();

  const builtPrompt = buildLifeReviewPrompt(context);
  const payloadDigest = await computePayloadSha256Hex(builtPrompt.userPrompt);
  const replyText = generateLocalSmartSummary(context);
  const latencyMs = Math.max(1, Date.now() - startedAtMs);
  const nowIso = new Date().toISOString();

  const auditRecord: AIAnalysisRequestRecord = {
    id: generateAuditId(),
    at: nowIso,
    createdAt: nowIso,
    module: moduleName,
    provider: 'local',
    model: 'lifehub-local-rule-engine',
    promptTemplateId: PROMPT_TEMPLATE_ID,
    payloadDigest,
    status: 'success',
    success: true,
    latencyMs,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    tokensUsed: 0,
  };

  await storage.saveRequestAudit(auditRecord);
  return {
    replyText,
    auditRecord,
  };
}

/**
 * 执行一次与 AI 顾问的互动对话消息发送（若已配置远程 API Key 或 Ollama 则调用远程模型，否则自动使用本地顾问回复），并写入纯指标审计记录。
 */
export async function executeAiChatMessage(
  context: AiPromptContext,
  chatHistory: readonly AiChatMessage[],
  options: RemoteAiClientOptions = {},
): Promise<AiAnalysisExecutionResult> {
  const storage = options.storage ?? new AiStorageService();
  const config = await storage.getConfigRecord();
  const apiKey = await storage.getDecryptedApiKey();
  const builtPrompt = buildLifeReviewPrompt(context);

  const canUseRemote =
    config.provider === 'ollama' ||
    ((config.provider === 'deepseek' || config.provider === 'openai-compatible') && Boolean(apiKey));

  if (canUseRemote) {
    return executeRemoteAiAnalysis(builtPrompt, {
      ...options,
      storage,
      moduleName: `chat-${context.topic ?? 'comprehensive'}`,
      chatHistory,
    });
  }

  // 未配置远程密钥时，使用零网络本地顾问引擎直接响应对话
  const lastUserMsg =
    [...chatHistory].reverse().find((m) => m.role === 'user')?.content ?? '';
  const startedAtMs = Date.now();
  const replyText = generateLocalChatReply(context, lastUserMsg);
  const payloadDigest = await computePayloadSha256Hex(`${builtPrompt.userPrompt}\n${lastUserMsg}`);
  const latencyMs = Math.max(1, Date.now() - startedAtMs);
  const nowIso = new Date().toISOString();

  const auditRecord: AIAnalysisRequestRecord = {
    id: generateAuditId(),
    at: nowIso,
    createdAt: nowIso,
    module: `chat-${context.topic ?? 'comprehensive'}`,
    provider: 'local',
    model: 'lifehub-local-chat-advisor',
    promptTemplateId: PROMPT_TEMPLATE_ID,
    payloadDigest,
    status: 'success',
    success: true,
    latencyMs,
    tokenUsage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    tokensUsed: 0,
  };
  await storage.saveRequestAudit(auditRecord);
  return {
    replyText,
    auditRecord,
  };
}
