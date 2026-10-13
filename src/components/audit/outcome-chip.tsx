import { Badge, type Tone } from '@/components/ui/badge';
import type { AuditDisplayState } from '@/lib/services/audit-queries';

const chips: Record<AuditDisplayState, { tone: Tone; text: string; title?: string }> = {
  ok: { tone: 'success', text: 'ok' },
  error: { tone: 'danger', text: 'error' },
  pending: { tone: 'info', text: 'pending' },
  interrupted: {
    tone: 'warning',
    text: 'interrupted',
    title: 'The process stopped during the store call: verify the state in the store',
  },
  possibly_interrupted: {
    tone: 'warning',
    text: 'possibly interrupted',
    title: 'Still pending after 10 minutes: verify the state in the store',
  },
};

export function OutcomeChip({ state }: { state: AuditDisplayState }) {
  const chip = chips[state];
  return (
    <Badge tone={chip.tone} title={chip.title}>
      {chip.text}
    </Badge>
  );
}
