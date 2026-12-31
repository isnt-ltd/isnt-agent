import { performance } from 'node:perf_hooks';
import { boundReceipt, tenantIdSchema, type WorkflowInput } from './contracts';
import type { OperatorInput, OperatorView } from './operator-contracts';
import type { Activities } from './activities';
import type { OperatorStore } from './operator-store';
import {
  destinationRequest,
  discardDestinationResponse,
  readDestinationJson,
} from './destination-client';
export function operatorActivities(op: OperatorStore, base: Activities, destination: string) {
  return {
    async operatorPrepare(input: OperatorInput) {
      const start = performance.now();
      await base.prepare(input.base);
      return performance.now() - start;
    },
    async operatorCommand(id: string) {
      return op.command(id);
    },
    async operatorProject(current: WorkflowInput, value: OperatorView, key: string, ms = 0) {
      await op.project(current.runId, value, key, ms);
    },
    async operatorApprove(current: WorkflowInput, id: string) {
      await op.approve(current, id);
    },
    async operatorRevise(current: WorkflowInput, id: string) {
      const start = performance.now();
      const change = await op.revise(current, id);
      return { ...change, ms: performance.now() - start };
    },
    async operatorWrite(current: WorkflowInput) {
      const start = performance.now();
      const result = await base.write(current);
      await base.transition(current, result.status, result);
      return { result, ms: performance.now() - start };
    },
    async operatorReject(current: WorkflowInput) {
      await op.store.transition(current.runId, 'rejected', 'operator/rejected');
    },
    async operatorReconcile(current: WorkflowInput) {
      const start = performance.now();
      const response = await destinationRequest(
        destination,
        `/effects/${tenantIdSchema.parse(current.tenantId)}/${current.operationId}`,
      );
      if (!response.ok) {
        await discardDestinationResponse(response);
        if (response.status === 404) return { found: false, ms: performance.now() - start };
        throw new Error('receipt_lookup_failed');
      }
      boundReceipt(current, await readDestinationJson(response));
      return { found: true, ms: performance.now() - start };
    },
  };
}
export type OperatorActivities = ReturnType<typeof operatorActivities>;
