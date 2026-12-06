import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';

/** One selectable build: a track release or an uploaded bundle (built by `play-candidates`). */
export interface BuildPickerOption {
  versionCode: string;
  /** release name, or "versionCode N (sha256…), not on any track" */
  label: string;
  /** AAB (bundle) or APK; shown as a prefix when given */
  type?: 'bundle' | 'apk';
  /** why the build cannot be picked; the option is disabled and the reason is appended */
  disabledReason?: string | null;
}

export interface BuildPickerProps {
  options: BuildPickerOption[];
  /** form field names; defaults match the promote and release forms */
  name?: string;
  manualName?: string;
  defaultValue?: string;
  /** the typed versionCode to show again (a GET form reloads the page with it in the query string) */
  manualDefaultValue?: string;
  /** allow typing a versionCode that is not in the list (validated server-side against bundles) */
  allowManual?: boolean;
  error?: string[];
}

const TYPE_LABEL = { bundle: 'AAB', apk: 'APK' } as const;

/** "AAB · 3.3.1 (331): not on any track" and, when disabled, " (cannot be sent: reason)". */
export function buildOptionText(o: BuildPickerOption): string {
  const prefix = o.type ? `${TYPE_LABEL[o.type]} · ` : '';
  const suffix = o.disabledReason ? ` (cannot be sent: ${o.disabledReason})` : '';
  return `${prefix}${o.label}${suffix}`;
}

/** Presentational: a build <select> plus an optional manual versionCode input. State stays in the form. */
export function BuildPicker({
  options,
  name = 'versionCode',
  manualName = 'manualVersionCode',
  defaultValue,
  manualDefaultValue,
  allowManual = true,
  error,
}: BuildPickerProps) {
  return (
    <div className="space-y-3">
      <Field htmlFor={`${name}-select`} label="Build" error={error}>
        <Select id={`${name}-select`} name={name} defaultValue={defaultValue ?? ''} required={!allowManual}>
          <option value="">{options.length === 0 ? 'No builds found' : 'Select a build'}</option>
          {options.map((o) => (
            <option key={o.versionCode} value={o.versionCode} disabled={Boolean(o.disabledReason)}>
              {buildOptionText(o)}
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
          <Input id={`${manualName}-input`} name={manualName} inputMode="numeric" pattern="[0-9]*" defaultValue={manualDefaultValue ?? ''} />
        </Field>
      ) : null}
    </div>
  );
}
