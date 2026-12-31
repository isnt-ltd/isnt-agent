import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {caseCommand,operatorCommand} from '../src/operator-contracts';
test('operator commands require exact revision tuple and strict synthetic fixture inputs',()=>{
  const body={version:1,requestId:randomUUID(),action:'approve',expected:{inputRevision:1,inputDigest:'b'.repeat(64),proposalRevision:1,digest:'a'.repeat(64),operationId:randomUUID(),state:'ready'}};
  assert(operatorCommand.safeParse(body).success);
  for(const expected of [{...body.expected,inputRevision:0},{...body.expected,operationId:'missing'},{...body.expected,digest:'wrong'}])assert(!operatorCommand.safeParse({...body,expected}).success);
  assert(!operatorCommand.safeParse({...body,tenantId:'tenant-b'}).success);
  assert(!caseCommand.safeParse({version:1,requestId:randomUUID(),batchId:randomUUID(),fixture:'private_document'}).success);
});
