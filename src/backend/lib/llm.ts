import OpenAI from "openai";
import { prisma } from "@/backend/lib/prisma";

let _client: OpenAI | null = null;

function writeAuditLog(params: {
  reviewId: string;
  model: string;
  stage: string;
  promptChars: number;
  responseChars: number;
  totalTokens?: number;
  durationMs: number;
  success: boolean;
  errorMsg?: string;
}) {
  // Fire-and-forget: 不阻塞分析流程，写入失败静默处理
  prisma.auditLog
    .create({ data: params })
    .catch((e: unknown) =>
      console.error("[AuditLog] 写入失败:", e instanceof Error ? e.message : e)
    );
}

function getClient(): OpenAI {
  if (!_client) {
    _client = new OpenAI({
      apiKey: process.env.DEEPSEEK_API_KEY,
      baseURL: "https://api.deepseek.com",
      // ⚠️ 不设 timeout 和 maxRetries —— SDK 的 timeout 对 DeepSeek 不生效
      // 改用 AbortController 实现可靠超时
    });
  }
  return _client;
}

const LLM_TIMEOUT_MS = 90_000; // 90s 硬超时

interface LLMCallOptions {
  model: "deepseek-v4-flash" | "deepseek-v4-pro";
  temperature?: number;
  thinking?: boolean;
  maxTokens?: number;
  audit?: {
    reviewId: string;
    stage: string;
  };
}







/**
 * 解析 LLM 返回的 JSON 内容（去除 markdown 代码块包裹）
 */
export function parseLLMResponse<T>(rawContent: string): T {
  const trimmed = rawContent.trim();

  // 1. 直接解析（最常见：纯 JSON 或 JSON 内含 markdown 代码块）
  try {
    const parsed = JSON.parse(trimmed) as T;
    logParseResult(parsed);
    return parsed;
  } catch { /* 有前言/后记/markdown包裹，继续尝试 */ }

  // 2. 找到最外层 { 和 }，提取 JSON
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const jsonStr = trimmed.slice(firstBrace, lastBrace + 1);
      const parsed = JSON.parse(jsonStr) as T;
      logParseResult(parsed);
      return parsed;
    } catch { /* 提取的部分无效 JSON */ }
  }

  console.error(`[LLM] JSON 解析失败! 原始内容 (前500字符):`, trimmed.slice(0, 500));
  return { raw: rawContent } as unknown as T;
}

function logParseResult<T>(parsed: T) {
  if (parsed && typeof parsed === "object" && "issues" in parsed) {
    const arr = (parsed as Record<string, unknown>).issues;
    console.log(`[LLM] JSON 解析成功, issues: ${Array.isArray(arr) ? arr.length : "N/A"}`);
  }
}

/**
 * 调用 DeepSeek API，返回解析后的 JSON
 */
export async function callLLM<T>(
  messages: { role: "system" | "user"; content: string }[],
  options: LLMCallOptions
): Promise<T> {
  const { model, temperature = 0.1, thinking = false, maxTokens = 8192, audit } = options;

  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const startTime = Date.now();
  console.log(`[LLM] ${model} 调用, prompt: ${totalChars} chars, max_tokens: ${maxTokens}`);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    console.error(`[LLM] ${model} 超时 (${LLM_TIMEOUT_MS / 1000}s)，中止请求`);
    controller.abort();
  }, LLM_TIMEOUT_MS);

  try {
    const response = await getClient().chat.completions.create(
      {
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...(thinking
          ? { extra_body: { thinking: { type: "enabled" } } as Record<string, unknown> }
          : {}),
      },
      { signal: controller.signal }
    );

    clearTimeout(timer);

    const message = response.choices[0]?.message;
    const finishReason = response.choices[0]?.finish_reason;
    const content = message?.content;

    const durationMs = Date.now() - startTime;
    const responseChars = content?.length || 0;

    console.log(
      `[LLM] ${model} 完成 (finish: ${finishReason}, tokens: ${response.usage?.total_tokens})`
    );

    // Fire-and-forget 审计日志
    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars,
        totalTokens: response.usage?.total_tokens,
        durationMs,
        success: true,
      });
    }

    if (!content) {
      // 即使空响应也记录审计
      if (audit) {
        writeAuditLog({
          reviewId: audit.reviewId,
          model,
          stage: audit.stage,
          promptChars: totalChars,
          responseChars: 0,
          totalTokens: response.usage?.total_tokens,
          durationMs,
          success: false,
          errorMsg: `empty response (finish_reason: ${finishReason})`,
        });
      }
      const msgRecord = message as unknown as Record<string, unknown> | undefined;
      const reasoningLen = msgRecord?.["reasoning_content"]
        ? String(msgRecord["reasoning_content"]).length
        : 0;
      throw new Error(
        `LLM returned empty response (finish_reason: ${finishReason}, reasoning_len: ${reasoningLen}). ` +
          `请增大 max_tokens。`
      );
    }

    return parseLLMResponse<T>(content);
  } catch (error: unknown) {
    clearTimeout(timer);
    const durationMs = Date.now() - startTime;
    const errMsg = error instanceof Error ? error.message : String(error);

    // Fire-and-forget 审计日志（失败）
    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars: 0,
        durationMs,
        success: false,
        errorMsg: errMsg,
      });
    }

    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`LLM 调用超时 (${LLM_TIMEOUT_MS / 1000}s): ${model}`);
    }
    throw error;
  }
}

/**
 * 流式调用 DeepSeek API，逐 token 回调，返回解析后的 JSON
 */
export async function callLLMStream<T>(
  messages: { role: "system" | "user"; content: string }[],
  options: LLMCallOptions,
  onToken: (delta: string) => void
): Promise<T> {
  const { model, temperature = 0.1, thinking = false, maxTokens = 8192, audit } = options;

  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const startTime = Date.now();
  console.log(`[LLM] ${model} 流式调用, prompt: ${totalChars} chars, max_tokens: ${maxTokens}`);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    console.error(`[LLM] ${model} 超时 (${LLM_TIMEOUT_MS / 1000}s)，中止请求`);
    controller.abort();
  }, LLM_TIMEOUT_MS);

  try {
    const stream = await getClient().chat.completions.create(
      {
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: true,
        ...(thinking
          ? { extra_body: { thinking: { type: "enabled" } } as Record<string, unknown> }
          : {}),
      },
      { signal: controller.signal }
    );

    let fullContent = "";
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta?.content || "";
      if (delta) {
        fullContent += delta;
        onToken(delta);
      }
    }

    clearTimeout(timer);
    const durationMs = Date.now() - startTime;
    console.log(`[LLM] ${model} 流式完成, 总长度: ${fullContent.length} chars`);

    // Fire-and-forget 审计日志
    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars: fullContent.length,
        durationMs,
        success: true,
      });
    }

    if (!fullContent) {
      if (audit) {
        writeAuditLog({
          reviewId: audit.reviewId,
          model,
          stage: audit.stage,
          promptChars: totalChars,
          responseChars: 0,
          durationMs,
          success: false,
          errorMsg: "empty stream response",
        });
      }
      throw new Error("LLM stream returned empty response. 请增大 max_tokens。");
    }

    return parseLLMResponse<T>(fullContent);
  } catch (error: unknown) {
    clearTimeout(timer);
    const durationMs = Date.now() - startTime;
    const errMsg = error instanceof Error ? error.message : String(error);

    // Fire-and-forget 审计日志（失败）
    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars: 0,
        durationMs,
        success: false,
        errorMsg: errMsg,
      });
    }

    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`LLM 调用超时 (${LLM_TIMEOUT_MS / 1000}s): ${model}`);
    }
    throw error;
  }
}

/**
 * 流式调用 DeepSeek API（含 reasoning），分别回调思考过程和内容
 */
export async function callFlashStreamWithReasoning<T>(
  messages: { role: "system" | "user"; content: string }[],
  options: {
    audit?: { reviewId: string; stage: string };
    maxTokens?: number;
  },
  onReasoning: (delta: string) => void,
  onContent: (delta: string) => void
): Promise<T> {
  const { maxTokens = 8192, audit } = options;
  const model = "deepseek-v4-flash";

  const totalChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  const startTime = Date.now();
  console.log(`[LLM] ${model} 流式+reasoning 调用, prompt: ${totalChars} chars`);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    console.error(`[LLM] ${model} 超时 (${LLM_TIMEOUT_MS / 1000}s)，中止请求`);
    controller.abort();
  }, LLM_TIMEOUT_MS);

  try {
    const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming = {
      model,
      messages,
      temperature: 0.1,
      max_tokens: maxTokens,
      stream: true,
    };
    // DeepSeek thinking via extra_body (not in OpenAI SDK types)
    (params as unknown as Record<string, unknown>)["extra_body"] = { thinking: { type: "enabled" } };

    const stream = await getClient().chat.completions.create(
      params,
      { signal: controller.signal }
    );

    let fullContent = "";
    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta;
      if (!delta) continue;

      // DeepSeek reasoning_content (思考过程)
      const reasoningDelta = (delta as Record<string, unknown>)["reasoning_content"];
      if (typeof reasoningDelta === "string" && reasoningDelta) {
        onReasoning(reasoningDelta);
      }

      // 常规 content
      if (delta.content) {
        fullContent += delta.content;
        onContent(delta.content);
      }
    }

    clearTimeout(timer);
    const durationMs = Date.now() - startTime;
    console.log(`[LLM] ${model} 流式+reasoning 完成, 总长度: ${fullContent.length} chars`);

    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars: fullContent.length,
        durationMs,
        success: true,
      });
    }

    if (!fullContent) {
      if (audit) {
        writeAuditLog({
          reviewId: audit.reviewId,
          model,
          stage: audit.stage,
          promptChars: totalChars,
          responseChars: 0,
          durationMs,
          success: false,
          errorMsg: "empty stream+reasoning response",
        });
      }
      throw new Error("LLM stream+reasoning returned empty response. 请增大 max_tokens。");
    }

    return parseLLMResponse<T>(fullContent);
  } catch (error: unknown) {
    clearTimeout(timer);
    const durationMs = Date.now() - startTime;
    const errMsg = error instanceof Error ? error.message : String(error);

    if (audit) {
      writeAuditLog({
        reviewId: audit.reviewId,
        model,
        stage: audit.stage,
        promptChars: totalChars,
        responseChars: 0,
        durationMs,
        success: false,
        errorMsg: errMsg,
      });
    }

    if (error instanceof Error && error.name === "AbortError") {
      throw new Error(`LLM 调用超时 (${LLM_TIMEOUT_MS / 1000}s): ${model}`);
    }
    throw error;
  }
}
export async function callFlash<T>(
  messages: { role: "system" | "user"; content: string }[],
  maxTokensOrOptions?: number | { maxTokens?: number; audit?: { reviewId: string; stage: string } }
): Promise<T> {
  const opts =
    typeof maxTokensOrOptions === "number"
      ? { maxTokens: maxTokensOrOptions }
      : maxTokensOrOptions || {};
  return callLLM<T>(messages, {
    model: "deepseek-v4-flash",
    maxTokens: opts.maxTokens,
    audit: opts.audit,
  });
}

/**
 * 深度通道：Pro 思考模式
 */
export async function callPro<T>(
  messages: { role: "system" | "user"; content: string }[]
): Promise<T> {
  return callLLM<T>(messages, {
    model: "deepseek-v4-pro",
    thinking: true,
    maxTokens: 16384, // 足够空间给 reasoning + 输出
  });
}
