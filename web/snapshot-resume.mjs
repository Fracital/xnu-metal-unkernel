export function gpuStateLostRefusal(extra) {
  if (extra?.gpuStateLost) return 'GPU state was lost during snapshot capture';
  return null;
}
