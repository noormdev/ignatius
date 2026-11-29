import type { ChangeClaim, ChangeItem, FeedbackTarget } from '../../../model/change-review';
import { CopySchemaName } from '../ui/CopySchemaName';

export function ReviewSchemaCopies({ item }: { item: ChangeItem | ChangeClaim | FeedbackTarget }) {
  const tables: string[] = [];
  const columns: string[] = [];
  if ('entity' in item) {
    tables.push(item.entity);
    if ('column' in item && item.column !== undefined) columns.push(item.column);
    if ('scope' in item && item.scope === 'example') columns.push(...(item.fields ?? []));
  } else if ('scope' in item && item.scope === 'relationship') {
    tables.push(item.source);
    if (item.target !== item.source) tables.push(item.target);
    columns.push(...Object.keys(item.on));
  } else if ('scope' in item && item.scope === 'flow' && item.storeKind === 'db' && item.node !== undefined) {
    tables.push(item.node);
  }
  if (tables.length === 0) return null;

  return (
    <span className="review-schema-copies">
      {tables.map(name => <CopySchemaName key={`table:${name}`} name={name} kind="table" />)}
      {columns.map(name => <CopySchemaName key={`column:${name}`} name={name} kind="column" />)}
    </span>
  );
}
