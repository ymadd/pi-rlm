// rlm feature `llm`: concurrency limit and retry classification (the model call itself is exercised by the bench).
import assert from "node:assert/strict";
import { test } from "node:test";
import { isTransient, Semaphore } from "../extensions/rlm/features/llm.ts";

test("Semaphore caps concurrent work and runs everything", async () => {
  const sem = new Semaphore(3);
  let active = 0;
  let peak = 0;
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      sem.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        return i;
      }),
    ),
  );
  assert.equal(peak, 3);
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("isTransient: rate limits and overload retry, bad requests do not", () => {
  for (const m of ["429 Too Many Requests", "Overloaded", "status 529", "rate_limit_error", "ECONNRESET", "Request timed out"]) assert.equal(isTransient(m), true, m);
  for (const m of ["400 invalid_request_error: prompt is too long", "authentication_error"]) assert.equal(isTransient(m), false, m);
});
