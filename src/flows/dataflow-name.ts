// No imports: the viewer bundle names arrows with these too.

/** `<from> -> <to>` by node name: process id, external id, or store name. */
export function dataflowName(edge: { from: { name: string }; to: { name: string } }): string {
  return edge.from.name + ' -> ' + edge.to.name;
}

/** A typed data flow name with its spacing normalized, or null when it is not `<from> -> <to>`. */
export function normalizeDataflowName(typed: string): string | null {
  const parts = typed.split('->').map(part => part.trim());
  const [from, to] = parts;
  if (parts.length !== 2 || !from || !to) return null;
  return from + ' -> ' + to;
}
