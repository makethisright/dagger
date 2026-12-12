import {
  extractJsonFromText,
  normalizeSchemaForGemini,
  normalizeSchemaForOpenAiStrict,
  type InferenceRequest,
  type InferenceResponse,
  type ReasoningConfig,
} from '@dagger/core/runtime';
import type {
  ConnectionProfileDTO,
  GenerationReasoningOverrideDTO,
  GenerationRequestDTO,
  GenerationResponseDTO,
  LlmMessageDTO,
  SpindleAPI,
} from 'lumiverse-spindle-types';

export function mapReasoningConfig(
  cfg: ReasoningConfig | undefined,
  forceOff = false,
): GenerationReasoningOverrideDTO {
  if (forceOff || cfg === undefined || cfg === 'off') {
    return { source: 'off' };
  }
  if (cfg === 'inherit') {
    return { source: 'inherit' };
  }
  return {
    source: 'custom',
    apiReasoning: true,
    ...(cfg.effort ? { effort: cfg.effort } : {}),
  };
}

function isAnthropicRoute(provider: string, model: string): boolean {
  const p = provider.toLowerCase();
  if (p === 'anthropic' || p === 'claude') return true;
  // Claude hosted on Google Vertex uses Anthropic message/tool semantics, not Gemini responseSchema
  if ((p === 'google_vertex' || p === 'vertex') && /claude/i.test(model)) return true;
  return false;
}

function isGeminiRoute(provider: string, model: string): boolean {
  if (isAnthropicRoute(provider, model)) return false;
  const p = provider.toLowerCase();
  return p === 'google' || p === 'gemini' || p === 'google_vertex' || p === 'vertex';
}

function isSchemaUnsupportedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  // Only fall back from strict json_schema -> json_object on schema/response_format rejections,
  // never on auth (401/403), rate limit (429), or network/5xx failures.
  if (/\b(401|403|429|500|502|503|504|unauthorized|forbidden|rate.?limit|timeout)\b/i.test(msg)) {
    return false;
  }
  return /\b(json_schema|response_format|strict|schema|structured|unsupported|invalid_request|400)\b/i.test(
    msg,
  );
}

function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|502|503|504|rate.?limit|overloaded|timeout)\b/i.test(msg);
}

function combineSignals(parent: AbortSignal, timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent.reason);
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Node timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent.removeEventListener('abort', onParentAbort);
    },
  };
}

async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new Error('Aborted');
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error('Aborted'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callRawOnce(
  spindle: SpindleAPI,
  connection: ConnectionProfileDTO,
  modelOverride: string | undefined,
  messages: LlmMessageDTO[],
  parameters: Record<string, unknown>,
  reasoning: GenerationReasoningOverrideDTO,
  tools: GenerationRequestDTO['tools'],
  signal: AbortSignal,
  userId?: string,
): Promise<GenerationResponseDTO> {
  const model = modelOverride || connection.model;
  // Pass explicit provider & model as required by direct-generation.ts:rawGenerate
  const payload = {
    type: 'raw' as const,
    connection_id: connection.id,
    provider: connection.provider,
    model,
    messages,
    parameters,
    reasoning,
    ...(tools ? { tools } : {}),
    ...(userId ? { userId } : {}),
    signal,
  } as GenerationRequestDTO & { provider: string; model: string };

  const rawResult = (await spindle.generate.raw(payload)) as GenerationResponseDTO;
  return rawResult;
}

/**
 * Provider-normalized inference execution over `spindle.generate.raw`.
 * Handles Anthropic forced tool_use (`tool_calls[0].args`), Gemini `responseJsonSchema`,
 * OpenAI/OpenRouter `strict: true` + `json_object` fallback, and 1 transient retry.
 */
export async function dispatchNormalizedInference(
  spindle: SpindleAPI,
  connection: ConnectionProfileDTO,
  modelOverride: string | undefined,
  req: InferenceRequest,
  userId?: string,
): Promise<InferenceResponse> {
  const { signal, cleanup } = combineSignals(req.signal, req.timeoutMs);
  const resolvedModel = modelOverride || connection.model;

  const baseParams: Record<string, unknown> = {
    ...(req.parameters?.temperature !== undefined ? { temperature: req.parameters.temperature } : {}),
    ...(req.parameters?.max_tokens !== undefined ? { max_tokens: req.parameters.max_tokens } : {}),
    ...(req.parameters?.top_p !== undefined ? { top_p: req.parameters.top_p } : {}),
    ...(req.parameters?.stop !== undefined ? { stop: req.parameters.stop } : {}),
  };

  const toLlmMessages = (msgs: InferenceRequest['messages']): LlmMessageDTO[] =>
    msgs.map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.name ? { name: m.name } : {}),
    }));

  const runWithTransientRetry = async (fn: () => Promise<GenerationResponseDTO>) => {
    try {
      return await fn();
    } catch (err) {
      if (signal.aborted || !isTransientError(err)) throw err;
      await sleepAbortable(750, signal);
      return await fn();
    }
  };

  try {
    if (req.mode === 'text') {
      const resp = await runWithTransientRetry(() =>
        callRawOnce(
          spindle,
          connection,
          modelOverride,
          toLlmMessages(req.messages),
          baseParams,
          mapReasoningConfig(req.reasoning, false),
          undefined,
          signal,
          userId,
        ),
      );
      return {
        text: resp.content ?? '',
        model: resolvedModel,
        usage: resp.usage
          ? {
              promptTokens: resp.usage.prompt_tokens,
              completionTokens: resp.usage.completion_tokens,
            }
          : undefined,
      };
    }

    // Structured output mode
    const schema = req.schema;
    if (!schema) {
      throw new Error(`Structured node '${req.nodeFqn}' is missing schema`);
    }

    // 1) Anthropic (including Claude on Vertex): forced tool_use (mandatory reasoning: off, read from tool_calls[0].args!)
    if (isAnthropicRoute(connection.provider, resolvedModel)) {
      const toolSchema = normalizeSchemaForOpenAiStrict(schema);
      const resp = await runWithTransientRetry(() =>
        callRawOnce(
          spindle,
          connection,
          modelOverride,
          toLlmMessages(req.messages),
          {
            ...baseParams,
            tool_choice: { type: 'tool', name: 'dagger_output' },
          },
          mapReasoningConfig(req.reasoning, true),
          [
            {
              name: 'dagger_output',
              description: 'Return the structured JSON output matching the required schema.',
              parameters: toolSchema,
            },
          ],
          signal,
          userId,
        ),
      );
      const toolCall = resp.tool_calls?.find((tc) => tc.name === 'dagger_output') ?? resp.tool_calls?.[0];
      const parsed = toolCall?.args ?? extractJsonFromText(resp.content ?? '');
      return {
        structured: parsed as Record<string, unknown>,
        model: resolvedModel,
        usage: resp.usage
          ? {
              promptTokens: resp.usage.prompt_tokens,
              completionTokens: resp.usage.completion_tokens,
            }
          : undefined,
      };
    }

    // 2) Google Gemini: responseMimeType + responseJsonSchema
    if (isGeminiRoute(connection.provider, resolvedModel)) {
      const gemSchema = normalizeSchemaForGemini(schema);
      const resp = await runWithTransientRetry(() =>
        callRawOnce(
          spindle,
          connection,
          modelOverride,
          toLlmMessages(req.messages),
          {
            ...baseParams,
            responseMimeType: 'application/json',
            responseJsonSchema: gemSchema,
          },
          mapReasoningConfig(req.reasoning, false),
          undefined,
          signal,
          userId,
        ),
      );
      const parsed = extractJsonFromText(resp.content ?? '');
      return {
        structured: parsed as Record<string, unknown>,
        model: resolvedModel,
        usage: resp.usage
          ? {
              promptTokens: resp.usage.prompt_tokens,
              completionTokens: resp.usage.completion_tokens,
            }
          : undefined,
      };
    }

    // 3) OpenAI / OpenAI-compatible / OpenRouter / NanoGPT: strict json_schema -> auto fallback to json_object
    const mode = req.structuredMode ?? 'auto';
    if (mode !== 'json_object') {
      try {
        const strictSchema = normalizeSchemaForOpenAiStrict(schema);
        const resp = await runWithTransientRetry(() =>
          callRawOnce(
            spindle,
            connection,
            modelOverride,
            toLlmMessages(req.messages),
            {
              ...baseParams,
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: 'dagger_output',
                  schema: strictSchema,
                  strict: true,
                },
              },
            },
            mapReasoningConfig(req.reasoning, false),
            undefined,
            signal,
            userId,
          ),
        );
        const parsed = extractJsonFromText(resp.content ?? '');
        return {
          structured: parsed as Record<string, unknown>,
          model: resolvedModel,
          usage: resp.usage
            ? {
                promptTokens: resp.usage.prompt_tokens,
                completionTokens: resp.usage.completion_tokens,
              }
            : undefined,
        };
      } catch (err) {
        if (mode === 'strict' || signal.aborted || !isSchemaUnsupportedError(err)) throw err;
        // Fall through to json_object + schema-injected prompt for cheap OpenRouter/Qwen endpoints
      }
    }

    const schemaHint = `\n\nRespond with a single valid JSON object matching this JSON Schema (no markdown fences, no commentary):\n${JSON.stringify(schema)}`;
    const fallbackMsgs = toLlmMessages(req.messages);
    if (fallbackMsgs.length > 0) {
      const last = fallbackMsgs[fallbackMsgs.length - 1]!;
      fallbackMsgs[fallbackMsgs.length - 1] = {
        ...last,
        content: typeof last.content === 'string' ? last.content + schemaHint : last.content,
      };
    }

    const resp = await runWithTransientRetry(() =>
      callRawOnce(
        spindle,
        connection,
        modelOverride,
        fallbackMsgs,
        {
          ...baseParams,
          response_format: { type: 'json_object' },
        },
        mapReasoningConfig(req.reasoning, false),
        undefined,
        signal,
        userId,
      ),
    );
    const parsed = extractJsonFromText(resp.content ?? '');
    return {
      structured: parsed as Record<string, unknown>,
      model: resolvedModel,
      usage: resp.usage
        ? {
            promptTokens: resp.usage.prompt_tokens,
            completionTokens: resp.usage.completion_tokens,
          }
        : undefined,
    };
  } finally {
    cleanup();
  }
}
