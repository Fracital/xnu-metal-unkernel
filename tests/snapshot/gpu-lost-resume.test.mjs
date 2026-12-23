import test from 'node:test';
import assert from 'node:assert/strict';
import { gpuStateLostRefusal } from '../../web/snapshot-resume.mjs';

test('gpuStateLostRefusal refuses resume when gpuStateLost is true', () => {
  assert.equal(
    gpuStateLostRefusal({ gpuStateLost: true }),
    'GPU state was lost during snapshot capture',
  );
  assert.equal(gpuStateLostRefusal({ gpuStateLost: false }), null);
  assert.equal(gpuStateLostRefusal({}), null);
  assert.equal(gpuStateLostRefusal(null), null);
});
