import { ExternalLink } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { updatePlayRolloutAction } from '@/app/(app)/products/[productId]/production/google/actions';
import { Alert } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { StateBadge } from '@/components/ui/state-badge';
import { Table, TBody, THead, Td, Th, Tr } from '@/components/ui/table';
import { PlayLive } from '@/components/production/play-live';
import type { PlayProductionView, PlayReleaseView, PlayWizardView } from '@/lib/services/google-release';
import { IN_REVIEW_MESSAGE } from '@/lib/stores/errors';
import { ActionDialog } from './action-dialog';
import { PlayReleaseForm } from './play-release-form';

const pct = (f: number | null) => (f === null ? 'unknown' : `${Math.round(f * 1000) / 10} %`);

/**
 * Play release wizard (screens.md): a status panel per production stage (domain-model.md §5.2), rollout controls
 * for the allowed operations only, and the new-release form when `startRelease` is allowed. In review, approved
 * but unpublished, and not-sent releases get Play Console guidance and no button (ADR-0013).
 */
export function PlayWizard({ view }: { view: PlayWizardView | PlayProductionView }) {
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader
          title={`${view.appName}: production`}
          actions={
            <>
              <StateBadge kind="google" stage={view.stage} />
              <ConsoleLink href={view.consoleUrl} />
            </>
          }
        />
        <CardBody className="space-y-4">
          <p className="text-sm text-gray-600">
            Managed publishing: <Badge tone="neutral">{view.managedPublishing}</Badge>{' '}
            <Link href={`/products/${view.productId}/settings`} className="text-blue-700 underline">
              change in product settings
            </Link>
          </p>
          <StatusPanel view={view} />
          {'live' in view ? <PlayLive live={view.live} /> : null}
          <ProductionTable releases={view.production} />
        </CardBody>
      </Card>
      <NewReleaseCard view={view} />
    </div>
  );
}

function ConsoleLink({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={buttonClass('ghost', 'sm')}>
      <ExternalLink className="size-3.5" aria-hidden />
      Open Play Console
    </a>
  );
}

function ProductionTable({ releases }: { releases: PlayReleaseView[] }) {
  if (releases.length === 0) return <p className="text-sm text-gray-600">No production releases yet.</p>;
  return (
    <Table>
      <THead>
        <Tr>
          <Th>Release</Th>
          <Th>versionCodes</Th>
          <Th>State</Th>
          <Th>Store state</Th>
        </Tr>
      </THead>
      <TBody>
        {releases.map((r) => (
          <Tr key={r.key}>
            <Td>{r.label}</Td>
            <Td className="font-mono text-xs">{r.versionCodes.join(', ')}</Td>
            <Td>{r.stateText}</Td>
            <Td className="font-mono text-xs">{r.rawState}</Td>
          </Tr>
        ))}
      </TBody>
    </Table>
  );
}

function StatusPanel({ view }: { view: PlayWizardView }) {
  const p = view.pending;
  switch (view.stage) {
    case 'idle':
      return <p className="text-sm text-gray-700">No pending production release. Start one below.</p>;
    case 'draft':
      return <Alert tone="info">A draft release exists ({p?.label}). Starting a release below replaces it.</Alert>;
    case 'in_review':
      return <Alert tone="warning">{p ? `${p.label} is in review. ` : ''}{IN_REVIEW_MESSAGE}.</Alert>;
    case 'not_sent':
      return <Alert tone="warning">{p?.label} is not sent for review: send it in Play Console.</Alert>;
    case 'approved_unpublished':
      return <Alert tone="warning">{p?.label} is approved: awaiting manual publish in Play Console.</Alert>;
    case 'rejected':
      return <Alert tone="danger">{p?.label} was rejected in review; see Play Console. Start a new release below.</Alert>;
    case 'rolling_out':
    case 'halted':
    case 'halted_no_fraction':
      return p ? <RolloutControls view={view} pending={p} /> : null;
  }
}

function PercentInput({ label, min, defaultValue }: { label: string; min: number; defaultValue?: string }) {
  return (
    <Field htmlFor="rollout-percent" label={label}>
      <Input id="rollout-percent" name="percent" type="number" min={min} max={99.9} step={0.1} defaultValue={defaultValue} className="max-w-32" />
    </Field>
  );
}

function RolloutControls({ view, pending }: { view: PlayWizardView; pending: PlayReleaseView }) {
  const can = (a: PlayWizardView['allowed'][number]) => view.allowed.includes(a);
  const fields = { storeAppId: view.storeAppId, versionCodes: pending.key };
  const current = pending.fraction !== null ? Math.round(pending.fraction * 1000) / 10 : null;
  const halted = view.stage !== 'rolling_out';
  const dialogs: ReactNode[] = [];

  if (can('setFraction')) {
    dialogs.push(
      <ActionDialog
        key="set"
        action={updatePlayRolloutAction}
        triggerLabel="Increase rollout"
        title={`Increase the rollout of ${pending.label}`}
        confirmLabel="Update rollout"
        fields={{ ...fields, op: 'set_fraction' }}
      >
        <p>Currently {pct(pending.fraction)}. The percentage can only increase.</p>
        <PercentInput label="New percentage" min={Math.min(99.9, (current ?? 0) + 0.1)} />
      </ActionDialog>,
    );
  }
  if (can('halt')) {
    dialogs.push(
      <ActionDialog
        key="halt"
        action={updatePlayRolloutAction}
        triggerLabel="Halt rollout"
        triggerVariant="danger"
        title={`Halt ${pending.label}`}
        confirmLabel="Halt"
        confirmVariant="danger"
        fields={{ ...fields, op: 'halt' }}
      >
        <p>No new users receive {pending.label}. Users who already updated keep it. You can resume later.</p>
      </ActionDialog>,
    );
  }
  if (can('resume')) {
    dialogs.push(
      <ActionDialog
        key="resume"
        action={updatePlayRolloutAction}
        triggerLabel="Resume rollout"
        title={`Resume ${pending.label}`}
        confirmLabel="Resume"
        fields={{ ...fields, op: 'resume' }}
      >
        <p>Resumes the staged rollout. Leave the percentage empty to keep {pct(pending.fraction)}.</p>
        <PercentInput label="Percentage (optional)" min={0.1} />
      </ActionDialog>,
    );
  }
  if (can('complete')) {
    const resumeToFull = view.stage === 'halted_no_fraction';
    dialogs.push(
      <ActionDialog
        key="complete"
        action={updatePlayRolloutAction}
        triggerLabel={resumeToFull ? 'Resume to 100 %' : 'Complete rollout (100 %)'}
        triggerVariant="primary"
        title={`Roll out ${pending.label} to everyone`}
        confirmLabel={resumeToFull ? 'Resume to 100 %' : 'Complete rollout'}
        mode="c2"
        token={view.packageName}
        fields={{ ...fields, op: 'complete' }}
      >
        <p>
          {pending.label} goes to 100 % of users and replaces the previous live release
          {resumeToFull ? ' (Play resumes this halted release only to 100 %)' : ''}. Commits with ERROR_IF_IN_REVIEW.
        </p>
      </ActionDialog>,
    );
  }

  return (
    <div className="space-y-3">
      <Alert tone={halted ? 'danger' : 'info'}>
        {pending.label}: {halted ? `rollout halted at ${pct(pending.fraction)}` : `rolling out to ${pct(pending.fraction)} of users`}.
      </Alert>
      <div className="flex flex-wrap items-start gap-3">{dialogs}</div>
    </div>
  );
}

function NewReleaseCard({ view }: { view: PlayWizardView }) {
  if (!view.allowed.includes('startRelease')) return null;
  const replacing = ['rolling_out', 'halted', 'halted_no_fraction'].includes(view.stage);
  const title = view.stage === 'rolling_out' ? 'Replace with a new release' : replacing ? 'Replace with a hotfix release' : 'New production release';
  const form =
    view.candidates.length > 0 ? (
      <PlayReleaseForm view={view} />
    ) : (
      <p className="text-sm text-gray-600">No uploaded builds found. Upload a build from CI first.</p>
    );
  return (
    <Card>
      <CardHeader title={title} />
      <CardBody>
        {replacing ? (
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              Show the form (the current rollout is superseded; the dialog lists it)
            </summary>
            <div className="pt-3">{form}</div>
          </details>
        ) : (
          form
        )}
      </CardBody>
    </Card>
  );
}
