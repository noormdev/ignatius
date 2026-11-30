import type { ComponentProps } from 'react';
import { CopySchemaName } from '../ui/CopySchemaName';

type SchemaName = ComponentProps<typeof CopySchemaName> & { display?: string };
export type ReviewLabelPart = string | SchemaName;

export function tableName(name: string, display?: string): SchemaName {
  return { name, kind: 'table', display };
}

export function columnName(name: string): SchemaName {
  return { name, kind: 'column' };
}

export function entityName(entity: string, column?: string): ReviewLabelPart[] {
  return column === undefined ? [tableName(entity)] : [tableName(entity), '.', columnName(column)];
}

export function plainReviewLabel(parts: ReviewLabelPart[]): string {
  return parts.map(part => typeof part === 'string' ? part : part.display ?? part.name).join('');
}

export function ReviewLabel({ parts }: { parts: ReviewLabelPart[] }) {
  return parts.map((part, index) => {
    if (typeof part === 'string') return part;
    const display = part.display ?? part.name;
    const last = display.match(/\P{Mark}\p{Mark}*$|.$/su)?.[0] ?? '';
    return (
      <span key={index} className="review-schema-name">
        {display.slice(0, display.length - last.length)}
        <span className="review-schema-name-end">
          {last}
          <CopySchemaName name={part.name} kind={part.kind} />
        </span>
      </span>
    );
  });
}
