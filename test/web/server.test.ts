import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { createWebServer, main } from '../../src/web/server.js';
import { makeTmpDir, removeTmpDir } from '../tmp.js';

let root: string;
before(async () => {
  root = await makeTmpDir('web-server');
});
after(async () => {
  await removeTmpDir(root);
});

describe('web server', () => {
  it('GET /hello answers 200 with a hello-world body, without a port', async () => {
    const app = createWebServer();
    try {
      const response = await app.inject({ method: 'GET', url: '/hello' });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { message: 'hello world' });
    } finally {
      await app.close();
    }
  });

  it('an unknown path is 404', async () => {
    const app = createWebServer();
    try {
      assert.equal((await app.inject({ method: 'GET', url: '/nope' })).statusCode, 404);
    } finally {
      await app.close();
    }
  });

  it('main returns 2 for a missing config and for an unknown argument', async () => {
    const quiet = console.error;
    console.error = () => {};
    try {
      assert.equal(await main(['--config', join(root, 'missing.yml')]), 2);
      assert.equal(await main(['--bogus']), 2);
    } finally {
      console.error = quiet;
    }
  });
});
