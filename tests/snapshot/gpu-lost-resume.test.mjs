import test from 'node:test';
import assert from 'node:assert/strict';

// Test the refusal predicate for gpuStateLost
function checkGpuStateLostRefusal(extra) {
  if (extra.gpuStateLost) {
    const why = 'GPU state was lost during snapshot capture';
    return { refused: true, why };
  }
  return { refused: false };
}

test('gpuLostRefusal predicate refuses resume when gpuStateLost is true', () => {
  const res1 = checkGpuStateLostRefusal({ gpuStateLost: true });
  assert.equal(res1.refused, true);
  assert.equal(res1.why, 'GPU state was lost during snapshot capture');

  const res2 = checkGpuStateLostRefusal({ gpuStateLost: false });
  assert.equal(res2.refused, false);

  const res3 = checkGpuStateLostRefusal({});
  assert.equal(res3.refused, false);
});
