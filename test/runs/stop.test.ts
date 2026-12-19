import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { makeTmpDir, removeTmpDir } from '../tmp.js';
import { clearStopMarker, closeRunSignal, isStopped, openRunSignal, readStopMarker, signalStop, writeStopMarker } from '../../src/runs/stop.js';

const dirs: string[] = [];
after(async () => {
  for (const d of dirs) await removeTmpDir(d);
});

describe('stop marker and run signal (FAC-28)', () => {
  it('writes, reads and clears the marker', async () => {
    const home = await makeTmpDir('stop');
    dirs.push(home);
    assert.equal(isStopped(home, 'FAC-1'), false);
    assert.equal(await readStopMarker(home, 'FAC-1'), undefined);
    await writeStopMarker(home, 'FAC-1', { requestedBy: 'U1', request: 'stop it', at: '2026-01-01T00:00:00Z' });
    assert.equal(isStopped(home, 'FAC-1'), true);
    assert.deepEqual(await readStopMarker(home, 'FAC-1'), { requestedBy: 'U1', request: 'stop it', at: '2026-01-01T00:00:00Z' });
    await clearStopMarker(home, 'FAC-1');
    assert.equal(isStopped(home, 'FAC-1'), false);
    await clearStopMarker(home, 'FAC-1');
  });

  it('signals the open run only', () => {
    assert.equal(signalStop('FAC-77'), false);
    const signal = openRunSignal('FAC-77');
    assert.equal(signal.aborted, false);
    assert.equal(signalStop('FAC-77'), true);
    assert.equal(signal.aborted, true);
    closeRunSignal('FAC-77');
    assert.equal(signalStop('FAC-77'), false);
  });
});
