import { ExternalLink, RefreshCw } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  cancelAppleReviewAction,
  releaseAppleVersionAction,
  removeSubmissionItemAction,
  resubmitAppleReviewAction,
  setApplePhasedArmedAction,
  setApplePhasedStateAction,
} from '@/app/(app)/products/[productId]/production/apple/actions';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { AppleSendForm } from '@/components/production/apple-send-form';
import { StateBadge } from '@/components/ui/state-badge';
import type { AppleProductionView, AppleVersionView, AppleWizardView } from '@/lib/services/apple-release';
import { ActionDialog } from './action-dialog';
import { AppleDraftForm } from './apple-draft-form';
import { PHASED_SCHEDULE_TEXT } from './phased';

/**
 * Apple production panels (design v2-rework §4.3): a "Next version" panel driven by the `pending` stage (the
 * one-step send while nothing is in flight; the draft form only for `unresolved`) and a "Live rollout" panel
 * driven by `rollout`, both derived from the fresh release context. Buttons exist only for allowed actions; the
 * services re-check them on fresh data.
 */
export function AppleWizard({ view: production }: { view: AppleProductionView }) {
  const view = production.wizard;
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title={`${view.appName}: next version`}
          actions={
            <>
              {view.pending ? <StateBadge kind="apple" stage={view.pending} /> : <Badge tone="warning">Unknown state</Badge>}
              <ConsoleLink href={view.consoleUrl} />
            </>
          }
        />
        <CardBody className="space-y-4">
          <PendingPanel view={view} production={production} />
        </CardBody>
      </Card>
      <RolloutPanel view={view} />
    </div>
  );
}

function ConsoleLink({ href, label = 'Open in App Store Connect' }: { href: string; label?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={buttonClass('ghost', 'sm')}>
      <ExternalLink className="size-3.5" aria-hidden />
      {label}
    </a>
  );
}

function RefreshLink({ view }: { view: AppleWizardView }) {
  return (
    <Link href={`/products/${view.productId}/production/apple`} className={buttonClass('secondary', 'sm')} prefetch={false}>
      <RefreshCw className="size-3.5" aria-hidden />
      Refresh
    </Link>
  );
}

function Summary({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-gray-500">{k}</dt>
          <dd className="text-gray-900">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

const releaseTypeText = (t: AppleVersionView['releaseType']) =>
  t === 'AFTER_APPROVAL' ? 'Automatically after approval' : t === 'MANUAL' ? 'Manually, after approval' : (t ?? 'unknown');

function versionRows(view: AppleWizardView, v: AppleVersionView): [string, ReactNode][] {
  return [
    ['Version', v.versionString],
    ['State', <code key="s" className="text-xs">{v.rawState}</code>],
    ['Build', v.build ? v.build.number : 'none'],
    ['Release', releaseTypeText(v.releaseType)],
    ['Phased release', v.phased ? v.phased.state : 'off'],
    ["What's New", view.whatsNewEnabled ? view.draft.whatsNew || '(unchanged / empty)' : 'not available on the first version'],
  ];
}

function PendingPanel({ view, production }: { view: AppleWizardView; production: AppleProductionView }) {
  const can = (a: AppleWizardView['allowed'][number]) => view.allowed.includes(a);
  const fields = { storeAppId: view.storeAppId };
  const v = view.version;
  const sub = view.submission;

  switch (view.pending) {
    case 'none':
    case 'draft':
    case 'ready_for_review':
      return (
        <>
          {production.prepared ? (
            <Alert tone="info">
              Version {production.prepared.versionString} is prepared but not submitted. Send to review continues from there.
            </Alert>
          ) : null}
          {view.pending === 'ready_for_review' ? (
            <Alert tone="info">A submission draft exists: Send to review will reuse it.</Alert>
          ) : null}
          {view.pending === 'none' ? (
            <p className="text-sm text-gray-600">No version in preparation. Sending creates a new version from the build.</p>
          ) : null}
          <AppleSendForm view={production} />
        </>
      );

    case 'settling':
      return (
        <div className="space-y-3">
          <Alert tone="info">Previous submission is cancelling / completing: wait, then Refresh.</Alert>
          <RefreshLink view={view} />
        </div>
      );

    case 'in_review':
      return (
        <div className="space-y-3">
          {v ? <Summary rows={versionRows(view, v)} /> : null}
          {sub && can('cancelReview') ? (
            <ActionDialog
              action={cancelAppleReviewAction}
              triggerLabel="Cancel review"
              triggerVariant="danger"
              title="Cancel the review"
              confirmLabel="Cancel review"
              confirmVariant="danger"
              fields={{ ...fields, submissionId: sub.id }}
            >
              <p>
                Removes version {v?.versionString} from App Review. The submission settles for a moment; you can submit
                again afterwards.
              </p>
            </ActionDialog>
          ) : null}
        </div>
      );

    case 'unresolved':
      return <UnresolvedPanel view={view} />;

    case 'awaiting_release':
      return v ? (
        <div className="space-y-3">
          <Alert tone="success">Approved: release when ready.</Alert>
          <Summary rows={versionRows(view, v)} />
          <div className="flex flex-wrap gap-3">
            {can('releaseVersion') ? (
              <ActionDialog
                action={releaseAppleVersionAction}
                triggerLabel="Release now"
                triggerVariant="primary"
                title={`Release ${v.versionString}`}
                confirmLabel="Release"
                mode="c2"
                token={v.versionString}
                fields={{ ...fields, versionId: v.id }}
              >
                <p>
                  Version {v.versionString} goes live on the App Store
                  {v.phased ? ' with a 7-day phased release' : ' for all users'}. This cannot be cancelled.
                </p>
              </ActionDialog>
            ) : null}
            {can('enablePhased') ? (
              <ActionDialog
                action={setApplePhasedArmedAction}
                triggerLabel="Enable phased release"
                title="Enable phased release"
                confirmLabel="Enable"
                fields={{ ...fields, versionId: v.id, enabled: 'true' }}
              >
                <p>The release then rolls out over 7 days: {PHASED_SCHEDULE_TEXT}.</p>
              </ActionDialog>
            ) : null}
            {can('disablePhased') ? (
              <ActionDialog
                action={setApplePhasedArmedAction}
                triggerLabel="Disable phased release"
                title="Disable phased release"
                confirmLabel="Disable"
                fields={{ ...fields, versionId: v.id, enabled: 'false' }}
              >
                <p>The release then goes to all users at once.</p>
              </ActionDialog>
            ) : null}
          </div>
        </div>
      ) : null;

    case 'releasing':
      return (
        <div className="space-y-3">
          <Alert tone="info">Going live (up to 24 h).</Alert>
          {v ? <Summary rows={versionRows(view, v)} /> : null}
          <RefreshLink view={view} />
        </div>
      );

    case null:
      return (
        <Alert tone="warning">
          Version {v?.versionString} is in state <code>{v?.rawState ?? 'unknown'}</code>, which this wizard does not handle:
          use App Store Connect.
        </Alert>
      );
  }
}

function UnresolvedPanel({ view }: { view: AppleWizardView }) {
  const sub = view.submission;
  const v = view.version;
  const fields = { storeAppId: view.storeAppId };
  const can = (a: AppleWizardView['allowed'][number]) => view.allowed.includes(a);
  return (
    <div className="space-y-4">
      <Alert tone="danger">
        App Review found issues. See the Resolution Center in App Store Connect, then edit the version and resubmit, or
        remove the rejected item.
      </Alert>
      {sub ? (
        <ul className="divide-y divide-gray-100 rounded-md border border-gray-200 text-sm">
          {sub.items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
              <span>
                {item.label}{' '}
                <Badge tone={item.state === 'REJECTED' ? 'danger' : item.state === 'ACCEPTED' ? 'success' : 'neutral'}>
                  {item.state}
                </Badge>
              </span>
              {item.removable && can('removeSubmissionItem') ? (
                <ActionDialog
                  action={removeSubmissionItemAction}
                  triggerLabel="Remove item"
                  title="Remove the rejected item"
                  confirmLabel="Remove"
                  confirmVariant="danger"
                  fields={{ ...fields, submissionId: sub.id, itemId: item.id }}
                >
                  <p>
                    Removes &quot;{item.label}&quot; from this submission. It cannot be re-added to this submission.
                    Removing every rejected item completes the submission.
                  </p>
                </ActionDialog>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-3">
        <ConsoleLink href={view.consoleUrl} label="See Resolution Center" />
        {sub && can('resolveAndResubmit') ? (
          <ActionDialog
            action={resubmitAppleReviewAction}
            triggerLabel="Resolve & resubmit"
            triggerVariant="primary"
            title="Resolve and resubmit"
            confirmLabel="Resubmit"
            fields={{ ...fields, submissionId: sub.id }}
          >
            <p>Marks every rejected item as resolved and sends the submission back to App Review.</p>
            {v ? <Summary rows={versionRows(view, v)} /> : null}
          </ActionDialog>
        ) : null}
        {sub && can('cancelReview') ? (
          <ActionDialog
            action={cancelAppleReviewAction}
            triggerLabel="Cancel submission"
            triggerVariant="danger"
            title="Cancel the submission"
            confirmLabel="Cancel submission"
            confirmVariant="danger"
            fields={{ ...fields, submissionId: sub.id }}
          >
            <p>Withdraws the whole submission. Apple may refuse this for a submission with unresolved issues.</p>
          </ActionDialog>
        ) : null}
      </div>
      {can('saveDraft') && v ? (
        <details className="rounded-md border border-gray-200 p-3">
          <summary className="cursor-pointer text-sm font-medium">Edit version {v.versionString}</summary>
          <div className="pt-3">
            <AppleDraftForm view={view} />
          </div>
        </details>
      ) : null}
    </div>
  );
}

function RolloutPanel({ view }: { view: AppleWizardView }) {
  const live = view.live;
  const phased = live?.phased;
  if (!live || !phased || (phased.state !== 'ACTIVE' && phased.state !== 'PAUSED')) return null;
  const can = (a: AppleWizardView['allowed'][number]) => view.allowed.includes(a);
  const fields = { storeAppId: view.storeAppId, phasedId: phased.id };
  return (
    <Card>
      <CardHeader title={`Live rollout: ${live.versionString}`} actions={<StateBadge kind="phased" stage={phased.state} />} />
      <CardBody className="space-y-3">
        <Summary
          rows={[
            ['Day', phased.day !== null ? `${phased.day} of 7` : 'unknown'],
            ['Paused so far', phased.totalPauseDuration !== null ? String(phased.totalPauseDuration) : 'unknown'],
            ['Pause budget', '30 days in total'],
          ]}
        />
        <div className="flex flex-wrap gap-3">
          {can('pausePhased') ? (
            <ActionDialog action={setApplePhasedStateAction} triggerLabel="Pause" title="Pause the phased release" confirmLabel="Pause" fields={{ ...fields, state: 'PAUSED' }}>
              <p>New users stop receiving {live.versionString} automatically until you resume.</p>
            </ActionDialog>
          ) : null}
          {can('resumePhased') ? (
            <ActionDialog action={setApplePhasedStateAction} triggerLabel="Resume" title="Resume the phased release" confirmLabel="Resume" fields={{ ...fields, state: 'ACTIVE' }}>
              <p>The 7-day rollout of {live.versionString} continues.</p>
            </ActionDialog>
          ) : null}
          {can('completePhased') ? (
            <ActionDialog
              action={setApplePhasedStateAction}
              triggerLabel="Release to all users"
              triggerVariant="primary"
              title="Release to all users"
              confirmLabel="Release to all"
              mode="c2"
              token={live.versionString}
              fields={{ ...fields, state: 'COMPLETE' }}
            >
              <p>Ends the phased release: {live.versionString} goes to every user. This cannot be undone.</p>
            </ActionDialog>
          ) : null}
        </div>
      </CardBody>
    </Card>
  );
}
