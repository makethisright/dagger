#!/usr/bin/env bun
/**
 * Deterministic local OpenAI-compatible mock LLM server for testing Dagger
 * end-to-end inside Lumiverse without spending API credits.
 *
 * Supports:
 *   - GET  /v1/models
 *   - POST /v1/chat/completions (streaming SSE & non-streaming JSON)
 *   - GET  /_mock/requests (inspect recorded calls)
 *   - POST /_mock/reset
 */

export interface RecordedRequest {
  timestamp: string;
  model: string;
  stream: boolean;
  responseFormat?: unknown;
  messages: Array<{ role: string; content: string }>;
}

// Builds a placeholder value that satisfies a JSON Schema: first enum value,
// minimum for numbers, and recursion into object properties and array items.
function sampleFromSchema(schema: any): unknown {
  if (!schema || typeof schema !== 'object') return null;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'object': {
      const out: Record<string, unknown> = {};
      for (const [key, sub] of Object.entries(schema.properties ?? {})) out[key] = sampleFromSchema(sub);
      return out;
    }
    case 'array':
      return schema.items ? [sampleFromSchema(schema.items)] : [];
    case 'string':
      return 'mock';
    case 'number':
    case 'integer':
      return typeof schema.minimum === 'number' ? schema.minimum : 0;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

function buildMockReply(body: Record<string, any>): string {
  const rf = body.response_format;
  const messages: Array<{ role: string; content: unknown }> = Array.isArray(body.messages) ? body.messages : [];
  const allText = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');

  if (rf?.type === 'json_schema') return JSON.stringify(sampleFromSchema(rf.json_schema?.schema));
  if (rf?.type === 'json_object') {
    if (allText.includes('ftg_delta')) {
      return JSON.stringify({ ftg_delta: 1, anx_delta: 1, del_delta: 0, scene_focus: 'Harbor dead drop' });
    }
    return '{}';
  }

  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lastText = typeof lastUser?.content === 'string' ? lastUser.content : '';
  return `Mock reply (${messages.length} messages in prompt). Last user message: ${lastText.slice(0, 200)}`;
}

export function startMockLlmServer(port = Number(process.env.MOCK_LLM_PORT || 18080)) {
  const requests: RecordedRequest[] = [];

  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === '/_mock/requests' && req.method === 'GET') {
        return Response.json({ count: requests.length, requests });
      }
      if (url.pathname === '/_mock/reset' && req.method === 'POST') {
        requests.length = 0;
        return Response.json({ ok: true });
      }
      if (url.pathname === '/v1/models' || url.pathname === '/models') {
        return Response.json({
          object: 'list',
          data: [
            { id: 'mock-qwen-fast', object: 'model', owned_by: 'dagger-mock' },
            { id: 'mock-flagship', object: 'model', owned_by: 'dagger-mock' },
          ],
        });
      }

      if (
        (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') &&
        req.method === 'POST'
      ) {
        const body = (await req.json()) as Record<string, any>;
        const model = String(body.model || 'mock-qwen-fast');
        const stream = Boolean(body.stream);
        const messages = (Array.isArray(body.messages) ? body.messages : []).map((m: any) => ({
          role: String(m.role || 'user'),
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        }));

        requests.push({
          timestamp: new Date().toISOString(),
          model,
          stream,
          responseFormat: body.response_format,
          messages,
        });

        const text = buildMockReply(body);
        const id = `chatcmpl-mock-${Date.now()}`;
        const created = Math.floor(Date.now() / 1000);

        if (!stream) {
          return Response.json({
            id,
            object: 'chat.completion',
            created,
            model,
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: text },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: Math.ceil(text.length / 4), total_tokens: 120 + Math.ceil(text.length / 4) },
          });
        }

        // Stream chunks over SSE
        const words = text.split(/(\s+)/);
        const encoder = new TextEncoder();
        const bodyStream = new ReadableStream({
          async start(controller) {
            for (const chunk of words) {
              const evt = {
                id,
                object: 'chat.completion.chunk',
                created,
                model,
                choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
              };
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
              await new Promise((r) => setTimeout(r, 8));
            }
            const doneEvt = {
              id,
              object: 'chat.completion.chunk',
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
              usage: { prompt_tokens: 150, completion_tokens: words.length, total_tokens: 150 + words.length },
            };
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(doneEvt)}\n\n`));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });

        return new Response(bodyStream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          },
        });
      }

      return Response.json({ error: 'Not found', path: url.pathname }, { status: 404 });
    },
  });

  return { server, requests };
}

if (import.meta.main) {
  const { server } = startMockLlmServer();
  console.log(`Dagger mock OpenAI server listening at http://${server.hostname}:${server.port}/v1`);
}
