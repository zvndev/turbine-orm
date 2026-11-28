/**
 * The few `expect` matchers these tests use, over node:assert. The sync tests are ported from
 * the docs search Headband's own docs run, and keeping their matchers keeps the port readable.
 */
import assert from 'node:assert/strict';

function matches(actual: unknown, expected: unknown): boolean {
  if (expected === null || typeof expected !== 'object') return Object.is(actual, expected);
  if (actual === null || typeof actual !== 'object') return false;
  return Object.entries(expected).every(([k, v]) => matches((actual as Record<string, unknown>)[k], v));
}

export function expect(actual: unknown) {
  return {
    toEqual: (expected: unknown) => assert.deepStrictEqual(actual, expected),
    toBe: (expected: unknown) => assert.strictEqual(actual, expected),
    toBeNull: () => assert.strictEqual(actual, null),
    toMatchObject: (expected: object) =>
      assert.ok(matches(actual, expected), `${JSON.stringify(actual)} does not match ${JSON.stringify(expected)}`),
    toContain: (part: unknown) =>
      assert.ok(
        Array.isArray(actual) ? actual.includes(part) : String(actual).includes(String(part)),
        `${JSON.stringify(actual)} does not contain ${JSON.stringify(part)}`,
      ),
    toHaveLength: (n: number) => assert.strictEqual((actual as { length: number }).length, n),
    toBeLessThanOrEqual: (n: number) => assert.ok((actual as number) <= n, `${actual} > ${n}`),
    toBeGreaterThan: (n: number) => assert.ok((actual as number) > n, `${actual} <= ${n}`),
    not: {
      toContain: (part: unknown) =>
        assert.ok(
          Array.isArray(actual) ? !actual.includes(part) : !String(actual).includes(String(part)),
          `${JSON.stringify(actual)} contains ${JSON.stringify(part)}`,
        ),
    },
    rejects: {
      toThrow: (message: string) =>
        assert.rejects(actual as Promise<unknown>, (err: Error) => {
          assert.ok(err.message.includes(message), `"${err.message}" does not include "${message}"`);
          return true;
        }),
    },
  };
}
