'use client';

import { type ChangeEvent, useActionState, useState } from 'react';
import { sendPlayBuildToProductionAction } from '@/app/(app)/products/[productId]/production/google/actions';
import { BuildPicker } from '@/components/play/build-picker';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Field } from '@/components/ui/field';
import { FormMessage } from '@/components/ui/form-message';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import type { ActionResult } from '@/lib/actions/result';
import type { PlayWizardView } from '@/lib/services/google-release';

const IDLE: ActionResult = { ok: true, message: '' };
const DEFAULT_PERCENT = '10';

/**
 * Play production release form (screens.md steps 1–4). The inputs are controlled here and posted by the C2 dialog as
 * hidden fields, so the dialog shows exactly what will be sent, including the planner dry-run of superseded and
 * retired releases. The server re-runs the planner and refuses when the supersede list changed.
 */
export function PlayReleaseForm({ view }: { view: PlayWizardView }) {
  const [result, dispatch] = useActionState(sendPlayBuildToProductionAction, IDLE);
  const initial = view.candidates.find((c) => c.versionCode === view.defaultVersionCode);
  const [versionCode, setVersionCode] = useState(view.defaultVersionCode ?? '');
  const [manual, setManual] = useState('');
  const [releaseName, setReleaseName] = useState(initial?.name ?? '');
  const [notes, setNotes] = useState(initial?.notes ?? '');
  const [mode, setMode] = useState<'full' | 'staged'>('staged');
  const [percent, setPercent] = useState(DEFAULT_PERCENT);
  const errors = result.ok ? {} : (result.error.fieldErrors ?? {});

  const effective = versionCode || manual.trim();
  const candidate = view.candidates.find((c) => c.versionCode === effective);
  const ineligible = candidate?.ineligible ?? null;
  // The typed package name is needed only when the send replaces a release (ADR-0013); the server re-checks it.
  const replaces = view.expectSuperseded.length > 0;
  const percentNumber = Number(percent);
  // An unedited prefill (the build's first-language notes) is not sent, so the build keeps its per-language notes
  // instead of having one language's text copied to every language.
  const sameText = (a: string, b: string) => a.replace(/\r\n?/g, '\n').trim() === b.replace(/\r\n?/g, '\n').trim();
  const sentNotes = candidate && sameText(notes, candidate.notes) ? '' : notes;
  const percentOk = mode === 'full' || (percent !== '' && percentNumber >= 0.1 && percentNumber <= 99.9);

  // BuildPicker is presentational (uncontrolled); its select / manual input changes bubble up here.
  function onPickerChange(e: ChangeEvent<HTMLDivElement>) {
    const el = e.target;
    if (!(el instanceof HTMLInputElement || el instanceof HTMLSelectElement)) return;
    if (el.name === 'manualVersionCode') {
      setManual(el.value);
      return;
    }
    if (el.name !== 'versionCode') return;
    setVersionCode(el.value);
    const c = view.candidates.find((x) => x.versionCode === el.value);
    if (c) {
      setReleaseName(c.name ?? '');
      setNotes(c.notes);
    }
  }

  const languages = view.languages.length
    ? `Copied to ${view.languages.length} language${view.languages.length === 1 ? '' : 's'}: ${view.languages.join(', ')}`
    : 'The app has no store listing languages';

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">1. Build</legend>
        <div onChange={onPickerChange}>
          <BuildPicker
            options={view.candidates.map((c) => ({
              versionCode: c.versionCode,
              label: `${c.label}: ${c.where}`,
              type: c.type,
              disabledReason: c.ineligible,
            }))}
            allowManual={false}
            defaultValue={view.defaultVersionCode ?? ''}
            error={errors.versionCode}
          />
        </div>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-gray-900">2. Release name and notes</legend>
        <Field htmlFor="play-release-name" label="Release name" hint="Optional; defaults to the build's existing name" error={errors.releaseName}>
          <Input id="play-release-name" value={releaseName} onChange={(e) => setReleaseName(e.target.value)} maxLength={100} />
        </Field>
        <Field
          htmlFor="play-notes"
          label="Release notes (plain text)"
          hint={`${languages}. Empty keeps the build's existing notes.`}
          error={errors.notes}
        >
          <Textarea id="play-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} rows={4} />
        </Field>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">3. Rollout</legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="play-mode" checked={mode === 'full'} onChange={() => setMode('full')} />
          Full rollout (100 %)
        </label>
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" name="play-mode" checked={mode === 'staged'} onChange={() => setMode('staged')} />
          Staged rollout
        </label>
        {mode === 'staged' ? (
          <Field htmlFor="play-percent" label="Percentage of users (0.1–99.9)" error={errors.percent}>
            <Input
              id="play-percent"
              type="number"
              min={0.1}
              max={99.9}
              step={0.1}
              value={percent}
              onChange={(e) => setPercent(e.target.value)}
              className="max-w-32"
            />
          </Field>
        ) : null}
      </fieldset>

      <div className="space-y-2">
        <ConfirmDialog
          action={dispatch}
          triggerLabel="4. Submit release"
          triggerVariant="primary"
          triggerDisabled={!effective || !percentOk || ineligible !== null}
          triggerTitle={
            !effective ? 'Choose a build first' : ineligible ? ineligible : !percentOk ? 'Enter a percentage between 0.1 and 99.9' : undefined
          }
          title="Send the production release for review"
          confirmLabel="Submit release"
          mode={replaces ? 'c2' : 'c1'}
          token={replaces ? view.packageName : undefined}
          fields={{
            storeAppId: view.storeAppId,
            versionCode: effective,
            releaseName,
            notes: sentNotes,
            mode,
            percent: mode === 'staged' ? percent : '',
            expectSuperseded: view.expectSuperseded.join(';'),
          }}
        >
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
            <dt className="text-gray-500">Build</dt>
            <dd>{candidate ? `${candidate.type === 'apk' ? 'APK' : 'AAB'} · ${candidate.label}` : `versionCode ${effective}`}</dd>
            <dt className="text-gray-500">Release name</dt>
            <dd>{releaseName || '(from the build)'}</dd>
            <dt className="text-gray-500">Notes</dt>
            <dd className="whitespace-pre-wrap">{sentNotes ? `${sentNotes} (${view.languages.length} languages)` : "(the build's existing notes)"}</dd>
            <dt className="text-gray-500">Rollout</dt>
            <dd>{mode === 'full' ? 'Full rollout (100 %)' : `Staged, ${percent} % of users`}</dd>
          </dl>
          {view.dryRun.superseded.length === 0 ? <p className="text-gray-700">Replaces no pending release.</p> : null}
          {view.dryRun.superseded.map((r) => (
            <p key={r.key} className="font-medium text-amber-800">
              Replaces {r.description}
            </p>
          ))}
          {mode === 'full'
            ? view.dryRun.retiredOnFull.map((r) => (
                <p key={r.key} className="text-gray-700">
                  Replaces live {r.label}
                </p>
              ))
            : null}
          <p className="text-xs text-gray-600">
            Commits with ERROR_IF_IN_REVIEW and sends the release for review. It fails if any change of the app is in
            review.
          </p>
        </ConfirmDialog>
        <FormMessage result={result} />
      </div>
    </div>
  );
}
