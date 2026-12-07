import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

// A socket path unique to this suite; no TCP, inherited PG variables, .pgpass,
// .psqlrc, developer server or external migration files. Match repo PG runners.
export async function withSocketPostgres(runTest) {
  const bin = ['/opt/homebrew/opt/postgresql@17/bin', ...[18,17,16,15].map(v => `/usr/lib/postgresql/${v}/bin`)]
    .find(dir => ['initdb','pg_ctl','psql'].every(name => existsSync(join(dir,name))));
  assert.ok(bin,'HR concurrency tests require local PostgreSQL 15+ binaries');
  const socket = mkdtempSync('/tmp/hr-bridge-');
  const data = join(socket,'data');
  const env = { HOME:socket, LC_ALL:'C', PATH:`${bin}:/usr/bin:/bin` };
  const args = ['-XwqAt','-v','ON_ERROR_STOP=1','-h',socket,'-p','55441','-U','postgres','-d','postgres'];
  const command = (name,argv,input) => execFileSync(join(bin,name),argv,{env,input,encoding:'utf8',timeout:30_000,stdio:'pipe'}).trim();
  const sql = input => command('psql',args,input);
  const asyncSql = statement => promisify(execFile)(join(bin,'psql'),[...args,'-c',statement],{env,encoding:'utf8',timeout:10_000});

  // Start a separate backend, run the real RPC and keep that transaction open
  // while the controller executes assertions through other psql connections.
  async function whileHolding(statement, assertions, { commit = false } = {}) {
    const child = spawn(join(bin,'psql'),args,{env,stdio:['pipe','pipe','pipe']});
    const closed = once(child,'close');
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    const lines = createInterface({input:child.stdout});
    const timer = setTimeout(() => child.kill('SIGKILL'),20_000);
    let success = false;
    try {
      child.stdin.write(`BEGIN;\n${statement}\n\\echo HR_LOCKS_HELD\n`);
      let ready = false;
      for await (const line of lines) {
        if (line === 'HR_LOCKS_HELD') { ready = true; break; }
      }
      assert.ok(ready,`holder did not reach the barrier: ${error}`);
      await assertions();
      success = true;
    } finally {
      child.stdin.end(commit && success ? 'COMMIT;\n' : 'ROLLBACK;\n');
      const [status] = await closed;
      clearTimeout(timer);
      assert.equal(status,0,error);
    }
  }
  try {
    command('initdb',['-D',data,'-U','postgres','-A','trust','--no-locale','--encoding=UTF8']);
    command('pg_ctl',['-D',data,'-l',join(socket,'server.log'),'-w','-t','15','-o',
      `-F -p 55441 -k ${socket} -c listen_addresses=''`, 'start']);
    assert.equal(sql('show listen_addresses;'),'');
    assert.equal(sql('show data_directory;'),data);
    await runTest({sql,asyncSql,whileHolding});
  } finally {
    if (existsSync(join(data,'postmaster.pid'))) command('pg_ctl',['-D',data,'-m','immediate','-w','stop']);
    rmSync(socket,{recursive:true,force:true});
  }
}