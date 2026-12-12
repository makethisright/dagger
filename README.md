# Dagger

**Dagger** is a declarative DAG-based prompt assembler, multi-connection turn orchestrator, and out-of-band swipe-aligned tracker plugin for [Lumiverse](https://github.com/prolix-oc/Lumiverse) (**Spindle**).

See:
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Architecture overview (packages, two-phase execution, caching, provider adapter, tracker storage)
- [docs/PRESET_AUTHORING.md](docs/PRESET_AUTHORING.md) — User-facing preset authoring guide (YAML/JSON schema, nodes, expressions, trackers, recipes)
- [docs/SPEC.md](docs/SPEC.md) — Full v1 specification & v1.1+ roadmap

## Highlights

- **Single Canonical Schema (`preset.metadata.dagger`):** Author in YAML 1.2 or JSON; validated, strictly type-checked, and planned in-memory (`<5 ms`).
- **Cache-Hot Post-History Pipelines:** Explicit `stable_prefix`, hysteresis-budgeted `budgeted_history`, and `volatile_suffix` keep provider KV caches hot while running cheap/fast auxiliary models (e.g. Qwen-class voices, beats, or drafts) before the chat's active connection streams the final reply.
- **Probabilistic `triggerChance`:** Give voice/council nodes a `[0, 1]` trigger chance so voices chime in at random without burning tokens when skipped.
- **Out-of-Band `swipe_dates`-Keyed Trackers:** Phase-owned (`pre` / `post`) trackers stored in `message.metadata.dagger.bySwipeDate` with zero chat-history pollution, stale-edit detection, click-to-edit footer pills, and one-click re-run/extract.
- **Zero-`eval` Safe AST Expressions:** Pure deterministic expressions (`clamp`, arithmetic, `compact`, `join`, `append`, `remove`, `rand`, `chance`) — passes Lumiverse's static backend scanner with `requested_capabilities: []`.

## Quick Start

```bash
bun install
bun test
bun run typecheck
bun run build
```

### Validate & Dry-Run the Reference Preset

Included in [examples/threadbare-zp-council.yaml](examples/threadbare-zp-council.yaml) is a ThreadBare-inspired minimalist spine with a probabilistic **ZERO PARADES** skill-voice council (voices from `makethisright/zpdata`) and FTG/ANX/DEL pressure trackers:

```bash
bun run validate examples/threadbare-zp-council.yaml
bun run dry-run examples/threadbare-zp-council.yaml --seed turn-1
bun run dry-run examples/threadbare-zp-council.yaml --seed turn-2
```

### Installing in Lumiverse

Install directly via GitHub URL (`https://github.com/makethisright/dagger`) in Lumiverse's Spindle extensions manager, enable Dagger on any Loom preset via the **Dagger** tab in the Preset Editor, import [examples/threadbare-zp-council.yaml](examples/threadbare-zp-council.yaml), and map the `council` and `extractor` slots to your preferred connections.
