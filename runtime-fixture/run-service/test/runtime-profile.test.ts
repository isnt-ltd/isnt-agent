import assert from 'node:assert/strict';
import test from 'node:test';
import { Client as PgClient } from 'pg';
import { runtimeProfile } from '../../src/runtime-profile';
import { Store, scopedDatabaseOptions } from '../../src/store';

test('the scoped API and worker require an isolated Temporal namespace and the revision-aware workflow', () => {
  const env = {RUN_SERVICE_MODE:'scoped',TEMPORAL_ADDRESS:'127.0.0.1:17776',TEMPORAL_NAMESPACE:'scoped-test',
    DESTINATION_URL:'http://127.0.0.1:17777/'};
  const api = runtimeProfile(env,'shared-api');
  const worker = runtimeProfile(env,'worker');
  assert.equal(api.namespace,worker.namespace);
  assert.equal(api.address,worker.address);
  assert.equal(worker.destination,'http://127.0.0.1:17777');
  for (const invalid of [{TEMPORAL_NAMESPACE:'default'},{TEMPORAL_NAMESPACE:''},{TEMPORAL_ADDRESS:'temporal:7233'},
    {TEMPORAL_ADDRESS:'127.0.0.1:99999'},{RUNTIME_WORKFLOW_REVISION:'v1'}]) {
    for (const entry of ['shared-api','worker'] as const) assert.throws(()=>runtimeProfile({...env,...invalid},entry));
  }
  for (const destination of ['http://destination:8092','http://user@127.0.0.1','http://127.0.0.1/other']) {
    assert.throws(()=>runtimeProfile({...env,DESTINATION_URL:destination},'worker'));
  }
  for (const url of ['postgres://db/profile','postgres://127.0.0.1/','postgres://127.0.0.1/p?options=alternate']) {
    assert.throws(()=>new Store(url,'scoped'));
  }
  assert.throws(()=>runtimeProfile({},'shared-api'));
  assert.equal(runtimeProfile({},'worker').namespace,'default');
  assert.equal(runtimeProfile({RUN_SERVICE_MODE:'synthetic'},'shared-api').profile,'fixture');
});

test('scoped PostgreSQL uses explicitly bounded connection fields and ignores conflicting ambient defaults',()=>{
  const settings={
    PGHOST:'example.invalid',PGPORT:'9999',PGUSER:'ambient-user',PGPASSWORD:'ambient-password',
    PGDATABASE:'ambient-db',PGSSLMODE:'verify-full',PGOPTIONS:'-csearch_path=other',
    PGAPPNAME:'ambient-app',PGCLIENTENCODING:'LATIN1'
  };
  const previous=Object.fromEntries(Object.keys(settings).map(name=>[name,process.env[name]]));
  Object.assign(process.env,settings);
  try{
    const options=scopedDatabaseOptions('postgres://explicit%2Duser:explicit%40password@127.0.0.1:15432/local_db');
    assert.deepEqual(options,{
      host:'127.0.0.1',port:15432,user:'explicit-user',password:'explicit@password',database:'local_db',
      ssl:false,options:'-csearch_path=public',client_encoding:'UTF8',application_name:'isnt-scoped-runtime'
    });
    // Construct the actual driver client (without connecting) so the assertion
    // covers node-postgres' option/environment precedence as well as our parser.
    const client=new PgClient(options) as unknown as {connectionParameters:Record<string,unknown>};
    for(const [name,value] of Object.entries(options))assert.equal(client.connectionParameters[name],value,name);
    assert.equal(scopedDatabaseOptions('postgresql://tester:synthetic@[::1]:15432/isolated').host,'::1');
  }finally{
    for(const [name,value] of Object.entries(previous)){
      if(value===undefined)delete process.env[name];else process.env[name]=value;
    }
  }
});

test('scoped PostgreSQL rejects missing authority, nonloopback and connection-mode overrides',()=>{
  for(const invalid of [
    'postgres://127.0.0.1:15432/local_db',
    'postgres://tester@127.0.0.1:15432/local_db',
    'postgres://:password@127.0.0.1:15432/local_db',
    'postgres://tester:password@127.0.0.1/local_db',
    'postgres://tester:password@localhost:15432/local_db',
    'postgres://tester:password@example.invalid:15432/local_db',
    'postgres://tester:password@127.0.0.1:0/local_db',
    'postgres://tester:password@127.0.0.1:65536/local_db',
    'postgres://tester:password@127.0.0.1:15432/',
    'postgres://tester:password@127.0.0.1:15432/local/db',
    'postgres://tester:password@127.0.0.1:15432/local_db?sslmode=require',
    'postgres://tester:password@127.0.0.1:15432/local_db?options=-csearch_path=other',
    'postgres://tester:password@127.0.0.1:15432/local_db#override',
    'postgres://tester%0A:password@127.0.0.1:15432/local_db',
    'postgres://tester:password%00@127.0.0.1:15432/local_db'
  ]) assert.throws(()=>scopedDatabaseOptions(invalid),/scoped_database_url_required/,invalid);
  const url='postgres://tester:password@127.0.0.1:15432/local_db';
  for(const name of ['PGREPLICATION','PGBINARY']){
    const previous=process.env[name];
    process.env[name]='true';
    try{assert.throws(()=>scopedDatabaseOptions(url),/scoped_database_url_required/);}
    finally{if(previous===undefined)delete process.env[name];else process.env[name]=previous;}
  }
});

test('fixture PostgreSQL requires explicit authority and retains its bounded disposable schema option',async()=>{
  for(const invalid of [
    undefined,'postgres://db/local_db','postgres://tester:password@db/local_db',
    'postgres://tester:password@db:5432/local_db?sslmode=require',
    'postgres://tester:password@db:5432/local_db?options=-csearch_path=isolated%20-csearch_path=other',
    'postgres://tester:password@db:5432/local_db?options=-csearch_path=isolated&sslmode=disable',
  ])assert.throws(()=>new Store(invalid as string,'fixture'),/runtime_database_url_required/);
  const standard=new Store('postgres://tester:password@db:5432/local_db','fixture');
  const schema=new Store('postgres://tester:password@127.0.0.1:15432/local_db?options=-csearch_path=isolated_test','fixture');
  try{
    assert.equal(standard.pool.options.host,'db');
    assert.equal(standard.pool.options.options,'-csearch_path=public');
    assert.equal(standard.pool.options.ssl,false);
    assert.equal(schema.pool.options.options,'-csearch_path=isolated_test');
    assert.equal(schema.pool.options.port,15432);
    assert.equal(schema.pool.options.application_name,'isnt-fixture-runtime');
  }finally{await standard.close();await schema.close();}
});
