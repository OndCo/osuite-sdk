// Leave room for up to five sequential children plus setup and cleanup in
// Vitest's own timer. Node reduces overflowing timers to a single millisecond.
const override = Number(process.env.OSUITE_TEST_SUBPROCESS_TIMEOUT_MS);
export const subprocessTimeout = Number.isSafeInteger(override) && override > 0 && override * 5 + 10_000 <= 2 ** 31 - 1
  ? override : 30_000;

export const subprocessTestOptions = (count = 1) => ({ timeout: count * subprocessTimeout + 10_000 });
