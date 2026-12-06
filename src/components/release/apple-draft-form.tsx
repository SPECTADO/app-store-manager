'use client';

import { useActionState, useState } from 'react';
import { saveAppleDraftAction } from '@/app/(app)/products/[productId]/production/apple/actions';
import { Alert } from '@/components/ui/alert';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { SubmitButton } from '@/components/ui/submit-button';
import { Textarea } from '@/components/ui/textarea';
import type { ActionResult } from '@/lib/actions/result';
import type { AppleWizardView } from '@/lib/services/apple-release';
import { PHASED_SCHEDULE_TEXT } from './phased';

const IDLE: ActionResult = { ok: true, message: '' };

/**
 * The "Next version" form (screens.md steps 1–4): version + release type, build, What's New, phased release.
 * Save runs saveDraft, which sends only what differs from the store (planAppleDraft).
 */
export function AppleDraftForm({ view }: { view: AppleWizardView }) {
  const [result, dispatch] = useActionState(saveAppleDraftAction, IDLE);
  const [versionString, setVersionString] = useState(view.draft.versionString);
  const [buildId, setBuildId] = useState(view.draft.buildId);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});
  const build = view.builds.find((b) => b.id === buildId);
  const mismatch = build?.marketingVersion && build.marketingVersion !== versionString.trim() ? build.marketingVersion : null;
  const localeNote = view.locales.length
    ? `Copied to ${view.locales.length} locale${view.locales.length === 1 ? '' : 's'}: ${view.locales.join(', ')}`
    : 'Copied to every locale of the version';

  return (
    <form action={dispatch} className="space-y-4">
      <input type="hidden" name="storeAppId" value={view.storeAppId} />
      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-gray-900">1. Version</legend>
        <Field htmlFor="apple-version" label="Version number" error={errors.versionString}>
          <Input
            id="apple-version"
            name="versionString"
            value={versionString}
            onChange={(e) => setVersionString(e.target.value)}
            required
            maxLength={32}
            className="max-w-40"
          />
        </Field>
        <div className="space-y-1 text-sm">
          <label className="flex items-center gap-2">
            <input type="radio" name="releaseType" value="MANUAL" defaultChecked={view.draft.releaseType === 'MANUAL'} />
            I release after approval
          </label>
          <label className="flex items-center gap-2">
            <input
              type="radio"
              name="releaseType"
              value="AFTER_APPROVAL"
              defaultChecked={view.draft.releaseType === 'AFTER_APPROVAL'}
            />
            Release automatically after approval
          </label>
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">2. Build</legend>
        <Field htmlFor="apple-build" label="App Store eligible build" error={errors.buildId}>
          <Select id="apple-build" name="buildId" value={buildId} onChange={(e) => setBuildId(e.target.value)}>
            <option value="">{view.builds.length ? 'No build yet' : 'No eligible builds found'}</option>
            {view.builds.map((b) => (
              <option key={b.id} value={b.id}>
                {b.label}
              </option>
            ))}
          </Select>
        </Field>
        {mismatch ? (
          <Alert tone="warning">
            The build&apos;s marketing version is {mismatch}, not {versionString.trim() || '(empty)'}.
          </Alert>
        ) : null}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">3. What&apos;s New</legend>
        <Field
          htmlFor="apple-whats-new"
          label="Release notes (plain text)"
          hint={view.whatsNewEnabled ? localeNote : "Not available on an app's first version"}
          error={errors.whatsNew}
        >
          <Textarea
            id="apple-whats-new"
            name="whatsNew"
            defaultValue={view.draft.whatsNew}
            maxLength={4000}
            rows={5}
            disabled={!view.whatsNewEnabled}
          />
          {/* lets the planner tell an unedited prefill from a real edit, so it never overwrites other locales' notes */}
          <input type="hidden" name="whatsNewPrefill" value={view.draft.whatsNew} />
        </Field>
      </fieldset>

      <fieldset className="space-y-1">
        <legend className="text-sm font-semibold text-gray-900">4. Phased release</legend>
        <Checkbox name="phased" defaultChecked={view.draft.phased} label="Release over 7 days (phased release)" />
        <p className="text-xs text-gray-500">
          Day 1–7: {PHASED_SCHEDULE_TEXT} of users with automatic updates. Can be paused.
        </p>
      </fieldset>

      <div className="flex items-center gap-3">
        <SubmitButton pendingLabel="Saving…">Save draft</SubmitButton>
      </div>
      <FormMessage result={result} />
    </form>
  );
}
