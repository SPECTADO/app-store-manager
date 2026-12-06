'use client';

import { useState } from 'react';
import { sendAppleBuildAction } from '@/app/(app)/products/[productId]/production/apple/actions';
import { Alert } from '@/components/ui/alert';
import { Checkbox } from '@/components/ui/checkbox';
import { Field } from '@/components/ui/field';
import { Table, TBody, Td, Th, THead, Tr } from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import { ActionDialog } from '@/components/release/action-dialog';
import { PHASED_SCHEDULE_TEXT } from '@/components/release/phased';
import type { AppleProductionView } from '@/lib/services/apple-release';

/** The cap of getReleaseContext (design v2-rework §2.3): said on the page, so an older build is not silently missing. */
export const RELEASE_BUILDS_NOTE =
  'The newest 50 uploads are listed, in every state. An older build cannot be sent from here: submit it in App Store Connect.';

/**
 * The one-step send (design v2-rework §4.3): pick a build, the version is the build's marketing version (read-only),
 * What's New, release type, phased. One C1 dialog lists the planned steps; the service re-plans on fresh state.
 */
export function AppleSendForm({ view }: { view: AppleProductionView }) {
  const [buildId, setBuildId] = useState(view.send.buildId);
  const [releaseType, setReleaseType] = useState(view.send.releaseType);
  const [phased, setPhased] = useState(view.send.phased);
  const [whatsNew, setWhatsNew] = useState(view.send.whatsNew);
  const whatsNewEnabled = view.wizard.whatsNewEnabled;
  const build = view.builds.find((b) => b.id === buildId);
  const sendable = build !== undefined && !build.ineligible;
  const localeNote = view.wizard.locales.length
    ? `Copied to ${view.wizard.locales.length} locale${view.wizard.locales.length === 1 ? '' : 's'}: ${view.wizard.locales.join(', ')}`
    : 'Copied to every locale of the version';
  const hasWhatsNew = whatsNewEnabled && whatsNew.trim() !== '';

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">1. Build</legend>
        {view.builds.length === 0 ? (
          <Alert tone="info">No builds found. Upload a build from Xcode or your CI, then reload.</Alert>
        ) : (
          <Table>
            <THead>
              <Tr>
                <Th className="w-8">
                  <span className="sr-only">Pick</span>
                </Th>
                <Th>Build</Th>
                <Th>Version</Th>
                <Th>Uploaded</Th>
              </Tr>
            </THead>
            <TBody>
              {view.builds.map((b) => (
                <Tr key={b.id} className={b.ineligible ? 'text-gray-400' : undefined}>
                  <Td>
                    <input
                      type="radio"
                      name="pickBuild"
                      value={b.id}
                      checked={b.id === buildId}
                      disabled={b.ineligible !== null}
                      title={b.ineligible ?? undefined}
                      aria-label={`Build ${b.number}`}
                      onChange={() => setBuildId(b.id)}
                    />
                  </Td>
                  <Td>
                    {b.number}
                    {b.ineligible ? <p className="mt-0.5 text-xs text-gray-500">{b.ineligible}</p> : null}
                  </Td>
                  <Td>{b.marketingVersion ?? 'none'}</Td>
                  <Td>{b.uploadedDate.slice(0, 10)}</Td>
                </Tr>
              ))}
            </TBody>
          </Table>
        )}
        <p className="text-xs text-gray-500">{RELEASE_BUILDS_NOTE}</p>
        <p className="text-sm text-gray-700">
          Version (the build&apos;s marketing version, read-only):{' '}
          <strong>{build?.marketingVersion ?? 'no build picked'}</strong>
        </p>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-semibold text-gray-900">2. What&apos;s New</legend>
        <Field
          htmlFor="apple-send-whats-new"
          label="Release notes (plain text)"
          hint={whatsNewEnabled ? localeNote : "Not available on an app's first version"}
        >
          <Textarea
            id="apple-send-whats-new"
            value={whatsNew}
            onChange={(e) => setWhatsNew(e.target.value)}
            maxLength={4000}
            rows={5}
            disabled={!whatsNewEnabled}
          />
        </Field>
      </fieldset>

      <fieldset className="space-y-1 text-sm">
        <legend className="text-sm font-semibold text-gray-900">3. Release</legend>
        <label className="flex items-center gap-2">
          <input type="radio" name="sendReleaseType" checked={releaseType === 'MANUAL'} onChange={() => setReleaseType('MANUAL')} />
          I release after approval
        </label>
        <label className="flex items-center gap-2">
          <input
            type="radio"
            name="sendReleaseType"
            checked={releaseType === 'AFTER_APPROVAL'}
            onChange={() => setReleaseType('AFTER_APPROVAL')}
          />
          Release automatically after approval
        </label>
        <Checkbox
          name="sendPhased"
          checked={phased}
          onChange={(e) => setPhased(e.target.checked)}
          label="Release over 7 days (phased release)"
        />
        <p className="text-xs text-gray-500">Day 1–7: {PHASED_SCHEDULE_TEXT} of users with automatic updates. Can be paused.</p>
      </fieldset>

      <ActionDialog
        action={sendAppleBuildAction}
        triggerLabel="Send to review"
        triggerVariant="primary"
        triggerDisabled={!sendable}
        triggerTitle={sendable ? undefined : (build?.ineligible ?? 'Pick a build first')}
        title="Send to App Review"
        confirmLabel="Send to review"
        fields={{
          storeAppId: view.storeAppId,
          buildId,
          releaseType,
          phased: phased ? 'true' : 'false',
          whatsNew: whatsNewEnabled ? whatsNew : '',
          whatsNewPrefill: view.send.whatsNew,
        }}
      >
        <p>This prepares the version and submits it to App Review:</p>
        <dl className="mt-2 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-gray-500">Version</dt>
          <dd>{build?.marketingVersion ?? ''}</dd>
          <dt className="text-gray-500">Build</dt>
          <dd>{build?.number ?? ''}</dd>
          <dt className="text-gray-500">Release</dt>
          <dd>{releaseType === 'AFTER_APPROVAL' ? 'Automatically after approval' : 'Manually, after approval'}</dd>
          <dt className="text-gray-500">Phased release</dt>
          <dd>{phased ? 'yes' : 'no'}</dd>
          <dt className="text-gray-500">What&apos;s New</dt>
          <dd>{hasWhatsNew ? 'yes' : 'no'}</dd>
        </dl>
        <p className="mt-3 text-sm font-medium">Planned steps</p>
        <ol className="list-decimal pl-5 text-sm">
          {(build?.steps ?? []).map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <p className="mt-2 text-xs text-gray-500">
          The steps are planned again on the current store state when you confirm.
        </p>
      </ActionDialog>
    </div>
  );
}
