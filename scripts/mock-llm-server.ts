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

const VOICE_LINES: Array<[RegExp, string]> = [
  [/DOPPELGÄNG/i, '[DOPPELGÄNG] Don’t blink first, gäng — grab the tape and make the alley blink instead.'],
  [/SHADOWPLAY/i, '[SHADOWPLAY] Sweep the rooftops opposite the tram wire before lifting that brick.'],
  [/SENSORS/i, '[SENSORS] Cold brine, wet rusted tin, and a dry click from a shuttered second-floor window.'],
  [/COLD READ/i, '[COLD READ] Whoever left this drop was shaking; the mortar crumbs are fresh on the left edge.'],
  [/STATEHOOD/i, '[STATEHOOD] SECURE THE INTELLIGENCE. Hesitation is indistinguishable from sabotage.'],
  [/ENTANGLEMENT/i, '[ENTANGLEMENT] Three districts east, a radio dial settles onto the exact frequency of your pulse.'],
  [/POETICS/i, '[POETICS] Keep the prose spare and rain-soaked — let the rusted key carry the weight.'],
];

function buildMockReply(body: Record<string, any>): string {
  const messages: Array<{ role: string; content: unknown }> = Array.isArray(body.messages)
    ? body.messages
    : [];
  const joined = messages
    .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
    .join('\n');

  const rfType = body.response_format?.type;
  if (rfType === 'json_schema' || rfType === 'json_object') {
    if (joined.includes('ftg_delta')) {
      return JSON.stringify({
        ftg_delta: 1,
        anx_delta: 1,
        del_delta: 0,
        scene_focus: 'Harbor dead drop',
      });
    }
    if (joined.includes('mode') && joined.includes('notes')) {
      return JSON.stringify({
        mode: 'exploration',
        notes: '- Check the loose brick\n- Listen for footsteps on wet cobbles',
      });
    }
    return JSON.stringify({ delta: -5 });
  }

  // Voice nodes identify themselves in their first system message. The main
  // reply prompt also contains voice names (inside the Inner Council block),
  // so matching against the whole prompt would answer it with a voice line.
  const firstSystem = String(body.messages?.find((m: any) => m?.role === 'system')?.content ?? '');
  for (const [pattern, line] of VOICE_LINES) {
    if (pattern.test(firstSystem)) return line;
  }

  // Main RP reply — acknowledge any Inner Council directives subtly!
  const councilActive = joined.includes('[Inner Council');
  return councilActive
    ? 'Rain hisses along the tram wires overhead. Beneath the loose brick, cold water pools around a salt-stained tape cassette and a rusted key — and somewhere down the quay, a single boot heel scrapes wet grit.'
    : 'Rain hisses along the tram wires overhead. Beneath the loose brick rests a waterlogged tape cassette.';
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
