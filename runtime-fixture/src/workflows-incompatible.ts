// Replay-only negative control. Never registered by the live worker.
import { proxyActivities } from '@temporalio/workflow';
const activity=proxyActivities<{incompatibleMigrationStep():Promise<void>}>({startToCloseTimeout:'8s'});
export async function reviewedUpdate():Promise<void> {await activity.incompatibleMigrationStep();}
