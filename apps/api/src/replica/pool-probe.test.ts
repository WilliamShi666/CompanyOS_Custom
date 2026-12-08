import { describe, expect, mock, test } from 'bun:test';
import * as realDb from '../shared/db';

let execute: () => Promise<unknown> = async () => [{ '?column?': 1 }];
mock.module('../shared/db', () => ({ ...realDb, db: { execute: () => execute() } }));
const { poolAnswers } = await import('./pool-probe');

describe('poolAnswers', () => {
  test('true when the pool runs the statement', async () => {
    execute = async () => [{ '?column?': 1 }];
    expect(await poolAnswers()).toBe(true);
  });

  test('false when the pool refuses it', async () => {
    execute = async () => {
      throw new Error('(EMAXCONNSESSION) max clients reached in session mode');
    };
    expect(await poolAnswers()).toBe(false);
  });

  test('false when it does not answer within the bound', async () => {
    execute = () => new Promise(() => {});
    const started = Date.now();
    expect(await poolAnswers(50)).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
