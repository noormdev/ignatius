import type { FlowExample, FlowProcess } from './flow-parse';

export type ProcessExampleBlock = { direction: 'in' | 'out'; entry: FlowExample; key: string };

/** A process's example tables in display order, named `<direction> · <counterpart> · <label>` (a repeat takes ` #<n>`);
 *  the change review and the viewer both key example rows by this name. */
export function processExampleBlocks(examples: FlowProcess['examples']): ProcessExampleBlock[] {
  if (!examples) return [];
  const seen = new Map<string, number>();
  const all = [
    ...examples.in.map(entry => ({ direction: 'in' as const, entry })),
    ...examples.out.map(entry => ({ direction: 'out' as const, entry })),
  ];
  return all.map(({ direction, entry }) => {
    const name = [direction, direction === 'in' ? entry.from : entry.to, entry.label].filter(Boolean).join(' · ');
    const repeat = seen.get(name) ?? 0;
    seen.set(name, repeat + 1);
    return { direction, entry, key: repeat === 0 ? name : `${name} #${repeat + 1}` };
  });
}
