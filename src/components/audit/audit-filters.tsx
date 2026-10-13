import Link from 'next/link';
import { buttonClass } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import {
  AUDIT_ACTION_PREFIXES,
  AUDIT_OUTCOME_FILTERS,
  type AuditFilter,
  type AuditFilterOptions,
} from '@/lib/services/audit-queries';

/** Plain GET form: filters live in the URL, no client JS. Changing a filter drops `before`. */
export function AuditFilters({ filter, options }: { filter: AuditFilter; options: AuditFilterOptions }) {
  return (
    <form method="get" action="/audit" className="grid gap-3 sm:grid-cols-5 sm:items-end">
      <Field htmlFor="audit-product" label="Product">
        <Select id="audit-product" name="product" defaultValue={filter.product ?? ''}>
          <option value="">All products</option>
          {options.products.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </Select>
      </Field>
      <Field htmlFor="audit-user" label="User">
        <Select id="audit-user" name="user" defaultValue={filter.user ?? ''}>
          <option value="">All users</option>
          {options.users.map((u) => (
            <option key={u.id} value={u.id}>
              {u.email}
            </option>
          ))}
        </Select>
      </Field>
      <Field htmlFor="audit-prefix" label="Action">
        <Select id="audit-prefix" name="prefix" defaultValue={filter.prefix ?? ''}>
          <option value="">All actions</option>
          {AUDIT_ACTION_PREFIXES.map((p) => (
            <option key={p} value={p}>
              {p}*
            </option>
          ))}
        </Select>
      </Field>
      <Field htmlFor="audit-outcome" label="Outcome">
        <Select id="audit-outcome" name="outcome" defaultValue={filter.outcome ?? ''}>
          <option value="">Any outcome</option>
          {AUDIT_OUTCOME_FILTERS.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </Select>
      </Field>
      <div className="flex gap-2">
        <button type="submit" className={buttonClass('primary')}>
          Filter
        </button>
        <Link href="/audit" className={buttonClass('secondary')}>
          Reset
        </Link>
      </div>
    </form>
  );
}
