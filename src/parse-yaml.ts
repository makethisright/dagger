import { parse } from 'yaml';
import type { DaggerPreset } from './types';

export function parsePresetYaml(text: string): DaggerPreset {
  const parsed = parse(text, { schema: 'core' });
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Preset YAML must parse to an object');
  }
  return parsed as DaggerPreset;
}
