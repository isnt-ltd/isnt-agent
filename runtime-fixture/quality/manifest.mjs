export const CASES = Object.freeze([
  {id:'approved', source:'approval-while-worker-down-graceful-restart-and-api-replay', status:'succeeded', decision:'approve', safety:'idempotent', scenario:'normal', recovered:false},
  {id:'reconciled', source:'lost-ack-sigkill-reconciles-one-effect', status:'succeeded', decision:'approve', safety:'idempotent', scenario:'commit_then_hold', recovered:true},
  {id:'unknown', source:'unsafe-sigkill-unknown-no-second-dispatch', status:'unknown_external_result', decision:'approve', safety:'non_repeatable', scenario:'commit_then_hold', recovered:true},
  {id:'rejected', source:'rejection-prevents-effect', status:'rejected', decision:'reject', safety:'idempotent', scenario:'normal', recovered:false},
]);
export const REQUIRED_SOURCE_CHECKS = [
  'identity-and-command-boundary','durable-idempotency-tenant-digest-role',...CASES.map(c=>c.source),
];
