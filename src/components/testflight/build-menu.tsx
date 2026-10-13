import {
  declareEncryptionAction,
  submitBetaReviewAction,
} from '@/app/(app)/products/[productId]/apple/actions';
import { ConfirmAction } from '@/components/product/confirm-action';
import type { BetaReviewInfo } from '@/lib/services/testflight';
import type { BuildRowActions } from '@/lib/services/testflight';

export interface BuildMenuProps {
  storeAppId: string;
  buildId: string;
  number: string;
  label: string;
  actions: BuildRowActions;
  /** null = not checked (no candidate, or the precheck failed) */
  precheck: BetaReviewInfo | null;
  precheckFailed?: boolean;
}

/** Row menu (<details>): Beta App Review submit (precheck blockers and warnings) and export compliance. */
export function BuildMenu({ storeAppId, buildId, number, label, actions, precheck, precheckFailed }: BuildMenuProps) {
  if (!actions.submitBetaReview && !actions.declareEncryption) return null;
  const blockers = precheck?.blockers ?? [];
  return (
    <details className="relative">
      <summary className="cursor-pointer text-xs text-blue-700">Actions</summary>
      <div className="absolute right-0 z-10 mt-1 w-72 space-y-2 rounded-md border border-gray-200 bg-white p-3 shadow-lg">
        {actions.submitBetaReview ? (
          <ConfirmAction
            action={submitBetaReviewAction}
            triggerLabel="Submit for beta review"
            title={`Submit build ${label} for Beta App Review`}
            confirmLabel="Submit"
            fields={{ storeAppId, buildId }}
            blocked={blockers.length > 0}
          >
            <p>
              Sends: submit build <strong>{label}</strong> to Apple for Beta App Review.
            </p>
            {precheckFailed ? <p className="text-amber-800">The precheck could not be read; it runs again when you confirm.</p> : null}
            {blockers.length > 0 ? (
              <div>
                <p className="font-medium text-red-700">Blocked until fixed in App Store Connect:</p>
                <ul className="list-disc pl-5">
                  {blockers.map((b) => (
                    <li key={b}>{b}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {(precheck?.warnings ?? []).length > 0 ? (
              <div>
                <p className="font-medium text-amber-800">Warnings:</p>
                <ul className="list-disc pl-5">
                  {(precheck?.warnings ?? []).map((w) => (
                    <li key={w}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </ConfirmAction>
        ) : null}
        {actions.declareEncryption
          ? ([true, false] as const).map((uses) => (
              <ConfirmAction
                key={String(uses)}
                action={declareEncryptionAction}
                triggerLabel={uses ? 'Declare: uses encryption' : 'Declare: no non-exempt encryption'}
                title={`Export compliance for build ${label}`}
                confirmLabel="Declare"
                confirmVariant="danger"
                mode="c2"
                token={number}
                fields={{ storeAppId, buildId, uses: String(uses) }}
              >
                <p>
                  Legal declaration: this build <strong>{uses ? 'uses' : 'does not use'}</strong> non-exempt encryption.
                </p>
              </ConfirmAction>
            ))
          : null}
      </div>
    </details>
  );
}
