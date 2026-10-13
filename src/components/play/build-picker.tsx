import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';

/** One selectable build: a track release or an uploaded bundle (built by `play-candidates`). */
export interface BuildPickerOption {
  versionCode: string;
  /** release name, or "versionCode N (sha256…), not on any track" */
  label: string;
}

export interface BuildPickerProps {
  options: BuildPickerOption[];
  /** form field names; defaults match the promote and release forms */
  name?: string;
  manualName?: string;
  defaultValue?: string;
  /** allow typing a versionCode that is not in the list (validated server-side against bundles) */
  allowManual?: boolean;
  error?: string[];
}

/** Presentational: a build <select> plus an optional manual versionCode input. State stays in the form. */
export function BuildPicker({
  options,
  name = 'versionCode',
  manualName = 'manualVersionCode',
  defaultValue,
  allowManual = true,
  error,
}: BuildPickerProps) {
  return (
    <div className="space-y-3">
      <Field htmlFor={`${name}-select`} label="Build" error={error}>
        <Select id={`${name}-select`} name={name} defaultValue={defaultValue ?? ''} required={!allowManual}>
          <option value="">{options.length === 0 ? 'No builds found' : 'Select a build'}</option>
          {options.map((o) => (
            <option key={o.versionCode} value={o.versionCode}>
              {o.label}
            </option>
          ))}
        </Select>
      </Field>
      {allowManual ? (
        <Field
          htmlFor={`${manualName}-input`}
          label="Or enter a versionCode"
          hint="Used only when no build is selected above."
        >
          <Input id={`${manualName}-input`} name={manualName} inputMode="numeric" pattern="[0-9]*" />
        </Field>
      ) : null}
    </div>
  );
}
