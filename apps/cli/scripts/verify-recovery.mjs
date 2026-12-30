import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Exercise the installed executable across processes, with an isolated profile
// and a loopback API. No real accounts, external requests or remote writes.
export async function verifyRecovery(bin, cwd, env) {
  const operationId = randomUUID();
  const operations = '/api/v1/operations';
  const calls = [];
  let mode = 'off';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === operations) {
      const query = JSON.parse(body);
      calls.push(query);
      if (query.action === 'status') return reply({ operationId, status: 'unknown' });
      if (mode === 'unauthorized') return reply({ error: { code: 'UNAUTHORIZED' } }, 401);
      return reply({
        mode,
        actions: mode === 'write' ? ['create-document'] : [],
        retentionDays: 30,
      });
    }
    calls.push([req.url, req.headers['mote-operation-id']]);
    if (req.url === '/api/v1/publish') {
      const id = '7Vk3mQ9x2NFaP4Ls';
      return reply({ id, url: 'https://package.example/' + id }, 201);
    }
    // Drop the entire response after receiving the tracked submission.
    res.destroy();
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const options = {
      cwd,
      env: {
        ...env,
        MOTE_API_URL: 'http://127.0.0.1:' + server.address().port,
        MOTE_TOKEN: 'package-test-only',
      },
      timeout: 15000,
    };
    const run = (...args) => exec(bin, [...args, '--json'], options);
    const pending = async () => JSON.parse((await run('operation', 'pending')).stdout).operations;
    const probe = { action: 'capabilities' };
    await writeFile(join(cwd, 'example.md'), '# Package check');
    const ordinary = JSON.parse((await run('example.md')).stdout);
    assert.equal(ordinary.id, '7Vk3mQ9x2NFaP4Ls');
    assert.equal(ordinary.operationId, undefined);
    assert.deepEqual(calls.splice(0), [probe, ['/api/v1/publish', undefined]]);

    await assert.rejects(run('example.md', '--operation-id', operationId), { code: 1 });
    mode = 'unauthorized';
    await assert.rejects(run('example.md'), { code: 1 });
    assert.deepEqual(await pending(), []);
    assert.deepEqual(calls.splice(0), [probe, probe]);

    mode = 'write';
    await assert.rejects(run('example.md', '--operation-id', operationId), { code: 1 });
    const records = await pending();
    assert.equal(records.length, 1);
    assert.equal(records[0].operationId, operationId);
    await assert.rejects(run('operation', 'status', operationId), (err) => {
      assert.equal(err.code, 3);
      assert.deepEqual(JSON.parse(err.stdout), { operationId, status: 'unknown' });
      return true;
    });
    assert.deepEqual(await pending(), records);
    const forgotten = await run('operation', 'forget', operationId, '--yes');
    assert.deepEqual(JSON.parse(forgotten.stdout), { removed: true });
    assert.deepEqual(await pending(), []);
    assert.deepEqual(calls, [
      probe,
      [operations + '/publish', operationId],
      { action: 'status', operationId },
    ]);
  } finally {
    server.close();
  }
}
