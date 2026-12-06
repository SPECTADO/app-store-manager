import { BuildPicker } from '@/components/play/build-picker';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Textarea } from '@/components/ui/textarea';
import type { PromoteContext } from '@/lib/services/play-tracks';

export interface PromoteFormValues {
  versionCode?: string;
  manualVersionCode?: string;
  notes?: string;
}

export const PROMOTE_NOTES_MAX = 500;

/**
 * Send a build to this track (design v2-rework §4.6). A GET form on the track page: submitting it reloads the page
 * with the choice in the query string, where the server runs the planner dry-run and offers the confirmation.
 * The target is the page's track; APK builds are in the list next to the bundles.
 */
export function PromoteForm({
  productId,
  track,
  ctx,
  values,
}: {
  productId: string;
  track: string;
  ctx: PromoteContext;
  values: PromoteFormValues;
}) {
  const options = ctx.candidates.map((c) => ({
    versionCode: c.versionCode,
    label: `${c.label} [${c.type === 'apk' ? 'APK' : 'AAB'}]: ${c.where}`,
  }));
  return (
    <Card>
      <CardHeader title={`Send a build to ${track}`} />
      <CardBody>
        <form method="get" action={`/products/${productId}/channels/google/${encodeURIComponent(track)}`} className="space-y-4">
          <input type="hidden" name="promote" value="1" />
          <BuildPicker options={options} defaultValue={values.versionCode ?? ''} manualDefaultValue={values.manualVersionCode ?? ''} />
          <Field
            htmlFor="promote-notes"
            label="Release notes (optional)"
            hint={`Plain text, at most ${PROMOTE_NOTES_MAX} characters; copied to every store listing language${ctx.languages.length ? ` (${ctx.languages.join(', ')})` : ''}.`}
          >
            <Textarea id="promote-notes" name="notes" maxLength={PROMOTE_NOTES_MAX} rows={3} defaultValue={values.notes ?? ''} />
          </Field>
          <Button type="submit" variant="primary">
            Review
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}
