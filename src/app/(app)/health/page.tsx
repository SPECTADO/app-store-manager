import { AccountsTable } from '@/components/health/accounts-table';
import { AppsTable } from '@/components/health/apps-table';
import { MockUserManagementControls } from '@/components/health/mock-controls';
import { SystemCard } from '@/components/health/system-card';
import { Card, CardHeader } from '@/components/ui/card';
import { currentTime } from '@/components/ui/relative-time';
import { requireUser } from '@/lib/auth/guards';
import { getHealthReport, mockControlsEnabled } from '@/lib/services/health';

export const dynamic = 'force-dynamic';

export default async function HealthPage() {
  const actor = await requireUser();
  const report = getHealthReport();
  const now = currentTime();
  const mockControls = actor.role === 'admin' && mockControlsEnabled();
  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Health</h1>
      <SystemCard system={report.system} stats={report.stats} now={now} />
      <AccountsTable accounts={report.accounts} now={now} />
      <AppsTable apps={report.apps} now={now} mockControls={mockControls} />
      {mockControls ? (
        <Card>
          <CardHeader title="Mock controls" />
          <div className="p-4">
            <MockUserManagementControls />
          </div>
        </Card>
      ) : null}
    </div>
  );
}
