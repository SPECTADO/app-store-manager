'use client';

import { type ReactNode, useState } from 'react';
import { Table, TBody, Td, Th, THead, Tr } from './table';

export interface SelectRow {
  id: string;
  cells: ReactNode[];
  disabledReason?: string;
  warn?: string;
}

/** Ids a select-all would check: every row that is not disabled. */
export function selectableIds(rows: SelectRow[]): string[] {
  return rows.filter((r) => !r.disabledReason).map((r) => r.id);
}

/**
 * A <table> with a checkbox column, meant to sit inside the caller's <form>: every checked row posts
 * `name=<id>`; select-all skips disabled rows. `selectable: false` renders the table without the column.
 */
export function SelectTable({
  name,
  head,
  rows,
  selectable,
  onSelectionChange,
}: {
  name: string;
  head: ReactNode[];
  rows: SelectRow[];
  selectable: boolean;
  onSelectionChange?: (ids: string[]) => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const all = selectableIds(rows);
  const update = (next: string[]) => {
    setSelected(next);
    onSelectionChange?.(next);
  };
  const toggle = (id: string) => update(selected.includes(id) ? selected.filter((x) => x !== id) : [...selected, id]);
  const allChecked = all.length > 0 && all.every((id) => selected.includes(id));

  return (
    <Table>
      <THead>
        <Tr>
          {selectable ? (
            <Th className="w-8">
              <input
                type="checkbox"
                aria-label="Select all"
                checked={allChecked}
                disabled={all.length === 0}
                onChange={() => update(allChecked ? [] : all)}
                className="size-4 rounded border-gray-300"
              />
            </Th>
          ) : null}
          {head.map((cell, i) => (
            <Th key={i}>{cell}</Th>
          ))}
        </Tr>
      </THead>
      <TBody>
        {rows.map((row) => (
          <Tr key={row.id}>
            {selectable ? (
              <Td>
                <input
                  type="checkbox"
                  name={name}
                  value={row.id}
                  aria-label={`Select ${row.id}`}
                  checked={selected.includes(row.id)}
                  disabled={!!row.disabledReason}
                  title={row.disabledReason}
                  onChange={() => toggle(row.id)}
                  className="size-4 rounded border-gray-300"
                />
              </Td>
            ) : null}
            {row.cells.map((cell, i) => (
              <Td key={i}>
                {cell}
                {i === 0 && row.warn ? <p className="mt-0.5 text-xs text-amber-700">{row.warn}</p> : null}
                {i === 0 && row.disabledReason ? <p className="mt-0.5 text-xs text-gray-500">{row.disabledReason}</p> : null}
              </Td>
            ))}
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
