'use client';

import { type ReactNode, useId, useState } from 'react';
import { Table, TBody, Td, Th, THead, Tr } from './table';

export interface SelectRow {
  id: string;
  /** what the row is, for the checkbox's accessible name ("3.4.0 (420)"); the id is used when absent */
  label?: string;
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
 * `name=<id>`; select-all skips disabled rows and stops at `maxSelected`. `selectable: false` renders the table
 * without the column. Pass `selected` to own the selection (controlled); without it the table keeps its own.
 */
export function SelectTable({
  name,
  head,
  rows,
  selectable,
  selected: controlled,
  maxSelected,
  onSelectionChange,
}: {
  name: string;
  head: ReactNode[];
  rows: SelectRow[];
  selectable: boolean;
  /** controlled selection: the caller keeps it in step through `onSelectionChange` */
  selected?: string[];
  /** select-all checks at most this many rows (the first ones) */
  maxSelected?: number;
  onSelectionChange?: (ids: string[]) => void;
}) {
  const [own, setOwn] = useState<string[]>([]);
  const reasonId = useId();
  const selected = controlled ?? own;
  const all = selectableIds(rows).slice(0, maxSelected);
  const update = (next: string[]) => {
    if (controlled === undefined) setOwn(next);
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
                  aria-label={`Select ${row.label ?? row.id}`}
                  aria-describedby={row.disabledReason ? `${reasonId}-${rows.indexOf(row)}` : undefined}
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
                {i === 0 && row.disabledReason ? (
                  <p id={`${reasonId}-${rows.indexOf(row)}`} className="mt-0.5 text-xs text-gray-500">
                    {row.disabledReason}
                  </p>
                ) : null}
              </Td>
            ))}
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}
