import { BuildPicker } from '@/components/play/build-picker';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { PromoteContext } from '@/lib/services/play-tracks';

export interface PromoteFormValues {
  versionCode?: string;
  manualVersionCode?: string;
  track?: string;
  notes?: string;
}

export const PROMOTE_NOTES_MAX = 500;

/**
 * Promote form (screens.md §3). A GET form: submitting it reloads the page with the choice in the query string,
 * where the server runs the planner dry-run and offers the confirmation. Production is not a target here.
 */
export function PromoteForm({ productId, ctx, values }: { productId: string; ctx: PromoteContext; values: PromoteFormValues }) {
  const options = ctx.candidates.map((c) => ({ versionCode: c.versionCode, label: `${c.label}: ${c.where}` }));
  return (
    <Card>
      <CardHeader title="Promote a build to a testing track" />
      <CardBody>
        <form method="get" action={`/products/${productId}/google`} className="space-y-4">
          <input type="hidden" name="promote" value="1" />
          <BuildPicker options={options} defaultValue={values.versionCode ?? ''} />
          <Field htmlFor="promote-track" label="Target track">
            <Select id="promote-track" name="track" required defaultValue={values.track ?? ''}>
              <option value="">Select a track</option>
              {ctx.targets.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            htmlFor="promote-notes"
            label="Release notes (optional)"
            hint={`Plain text, at most ${PROMOTE_NOTES_MAX} characters; copied to every store listing language${ctx.languages.length ? ` (${ctx.languages.join(', ')})` : ''}.`}
          >
            <Textarea id="promote-notes" name="notes" maxLength={PROMOTE_NOTES_MAX} rows={3} defaultValue={values.notes ?? ''} />
          </Field>
          <Button type="submit" variant="primary">
            Review promotion
          </Button>
        </form>
      </CardBody>
    </Card>
  );
}
