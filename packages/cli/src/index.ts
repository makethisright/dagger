#!/usr/bin/env bun
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  executePhase1,
  executePhase2,
  hashValue,
  parsePresetText,
  serializePresetJson,
  validatePresetDocument,
  type DaggerPresetDocument,
  type LlmMessage,
  type RuntimeHost,
} from '@dagger/core';

function usage(): void {
  console.log(`Dagger Reference CLI

Usage:
  dagger validate <preset.yaml|json>
  dagger dry-run  <preset.yaml|json> [--seed <nonce>] [--user <text>] [--reply <text>]
  dagger export-json <preset.yaml> [out.json]
`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const filePath = args[1];

  if (!cmd || cmd === '--help' || cmd === '-h' || !filePath) {
    usage();
    process.exit(cmd === '--help' || cmd === '-h' ? 0 : 1);
  }

  const absPath = resolve(process.cwd(), filePath);
  const rawText = readFileSync(absPath, 'utf8');
  const parsed = parsePresetText(rawText);
  if (parsed.error) {
    console.error(`PARSE_ERROR: ${parsed.error}`);
    process.exit(1);
  }

  const val = validatePresetDocument(parsed.document);
  for (const d of val.diagnostics) {
    const tag = d.severity === 'error' ? 'ERROR' : 'WARN ';
    console.error(`[${tag}] ${d.code} at ${d.path}: ${d.message}`);
  }

  if (!val.ok || !val.plan) {
    console.error(`\nValidation failed with ${val.diagnostics.filter((d) => d.severity === 'error').length} error(s).`);
    process.exit(1);
  }

  const plan = val.plan;
  const doc = plan.document as DaggerPresetDocument;

  if (cmd === 'validate') {
    console.log(`✓ Valid Dagger preset: ${doc.meta?.name ?? filePath}`);
    console.log(`  Modules:   ${Object.keys(doc.modules).join(', ')}`);
    console.log(`  Slots:     ${Object.keys(doc.slots ?? {}).join(', ') || '(inherit_chat only)'}`);
    console.log(`  Phase 1:   ${plan.phase1Nodes.size} reachable node(s), ${plan.preTrackers.length} pre tracker(s)`);
    console.log(`  Phase 2:   ${plan.phase2OnlyNodes.size} post-only node(s), ${plan.postTrackers.length} post tracker(s)`);
    if (plan.cacheWarnings.length > 0) {
      console.log(`  Warnings:  ${plan.cacheWarnings.length} cache-stability warning(s)`);
    }
    process.exit(0);
  }

  if (cmd === 'export-json') {
    const outJson = serializePresetJson(doc);
    const outPath = args[2];
    if (outPath) {
      writeFileSync(resolve(process.cwd(), outPath), outJson + '\n', 'utf8');
      console.log(`✓ Exported canonical JSON to ${outPath}`);
    } else {
      console.log(outJson);
    }
    process.exit(0);
  }

  if (cmd === 'dry-run') {
    const seed = getFlag(args, '--seed') ?? 'fixture-seed-1';
    const userMsg = getFlag(args, '--user') ?? 'I step out into the rain-slicked alley and check the dead drop.';
    const sampleReply =
      getFlag(args, '--reply') ??
      'Rain hisses off the tram wires. Under the loose brick sits a waterlogged tape cassette and a rusted key.';

    const fixtureHost: RuntimeHost = {
      async resolveLumiSource(source) {
        switch (source) {
          case 'char':
            return 'Hershel';
          case 'user':
            return 'Operant';
          case 'persona':
            return 'A burned field agent returning to Portofiro with a half-forgotten cover.';
          case 'description':
            return 'Portofiro: a damp, brine-soaked republic of spies, ghosts, and peeling murals.';
          case 'personality':
            return 'Wry, observant, exhausted, razor-sharp under pressure.';
          case 'scenario':
            return 'Midnight on the harborfront. Someone left a signal at the old tram depot.';
          case 'last_user_message':
            return userMsg;
          case 'last_char_message':
            return 'The harbour fog hangs low over the quay.';
          case 'world_info_text':
            return '';
          case 'memories_text':
            return '';
          case 'generation_type':
            return 'normal';
          case 'is_continue':
            return false;
          case 'history':
          case 'native_messages':
            return [
              { role: 'assistant', content: 'The harbour fog hangs low over the quay.', __isChatHistory: true },
              { role: 'user', content: userMsg, __isChatHistory: true },
            ] satisfies LlmMessage[];
          default:
            return '';
        }
      },
      async resolveMacro(tpl) {
        return `[macro:${tpl}]`;
      },
      async describeSlot(slot) {
        return { key: `dry:${slot}`, model: `dry-run-${slot}` };
      },
      async runInference() {
        throw new Error('dry-run must never invoke live inference');
      },
    };

    const prevTrackers: Record<string, unknown> = {};
    for (const [fqn, tr] of plan.trackers.entries()) {
      prevTrackers[fqn] = tr.decl.initial;
    }

    const p1 = await executePhase1(plan, {
      chatId: 'cli-dry-run',
      generationId: `dry-${seed}`,
      presetHash: hashValue(doc),
      parentMessageId: 'fixture-parent',
      parentSwipeKey: '1',
      parentContentHash: 'fixture-hash',
      swipeNonce: seed,
      isDryRun: true,
      prevTrackers,
      host: fixtureHost,
    });

    console.log(`=== Dagger Dry-Run (seed: ${seed}) ===`);
    console.log('\n--- Phase 1 Node Trace ---');
    for (const n of p1.trace.nodes) {
      console.log(`  [P1] ${n.nodeId.padEnd(28)} ${n.status.padEnd(15)} (${n.durationMs}ms)`);
    }

    console.log(`\n--- Assembled Reply Messages (${p1.messages.length}) ---`);
    p1.messages.forEach((m, i) => {
      const label = p1.breakdownHints[i]?.name ?? m.role;
      console.log(`\n[${i}] role=${m.role} (${label})\n${m.content}`);
    });

    if (plan.postTrackers.length > 0) {
      const p2 = await executePhase2(plan, {
        chatId: 'cli-dry-run',
        generationId: `dry-${seed}`,
        messageId: 'fixture-msg',
        swipeKey: '2',
        replyText: sampleReply,
        prevTrackers,
        phase1PreValues: p1.preTrackerValues,
        phase1NodeOutputs: p1.nodeOutputs,
        swipeNonce: seed,
        isDryRun: true,
        host: fixtureHost,
      });
      console.log('\n--- Phase 2 Settled Trackers (mocked) ---');
      console.log(JSON.stringify(p2.values, null, 2));
    }
    process.exit(0);
  }

  console.error(`Unknown command '${cmd}'`);
  usage();
  process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
