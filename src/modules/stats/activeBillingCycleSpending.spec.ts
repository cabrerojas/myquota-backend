import { afterAll, afterEach, beforeAll, beforeEach, expect, it, jest } from '@jest/globals';
import { createClient } from '@supabase/supabase-js';
import express, { NextFunction, Request, Response } from 'express';
import { Server } from 'node:http';
import { AddressInfo } from 'node:net';

import { getSupabaseAdmin } from '@config/supabase';
import createStatsRouter from './stats.routes';

jest.mock('@config/supabase', () => ({ getSupabaseAdmin: jest.fn() }));
jest.mock('@shared/middlewares/auth.middleware', () => ({
  authenticate: (req: Request, res: Response, next: NextFunction) => {
    if (!req.headers.authorization) {
      res.status(401).json({ message: 'Acceso no autorizado: Token no encontrado' });
      return;
    }
    req.user = { userId: req.headers.authorization.slice('Bearer '.length) };
    next();
  },
}));

const owner = '00000000-0000-4000-8000-000000000001';
const cardId = '00000000-0000-4000-8000-000000000002';
const otherCardId = '00000000-0000-4000-8000-000000000003';
const deletedCardId = '00000000-0000-4000-8000-000000000004';
const unknownCardId = '00000000-0000-4000-8000-000000000005';
const startDate = '2026-04-04';
const endDate = '2026-04-06';
const deleted = '2026-04-04T12:00:00Z';

function period(id: string, fields: Partial<Record<string, string>> = {}) {
  return { id, credit_card_id: cardId, start_date: startDate, end_date: endDate, deleted_at: null, ...fields };
}

function movement(id: string, transaction_date: string, amount: number, currency = 'CLP', fields = {}) {
  return { id, credit_card_id: cardId, transaction_date, amount, currency, deleted_at: null, ...fields };
}

type Row = Record<string, string | number | null>;
let rows: Record<string, Row[]>;
const queries: URL[] = [];

// Exercise the real PostgREST client's query encoding without contacting Supabase.
function databaseFetch(input: string | URL | globalThis.Request, init?: RequestInit) {
  const url = new URL(String(input));
  queries.push(url);
  expect(init?.method).toBe('GET');
  const table = url.pathname.split('/').pop() ?? '';
  const params = url.searchParams;
  let result = [...rows[table]];
  for (const [key, filter] of params) {
    if (['select', 'order', 'limit', 'offset'].includes(key)) continue;
    const [operation, value] = filter.split('.');
    result = result.filter((row) => {
      const actual = String(row[key]);
      switch (operation) {
        case 'eq': return actual === value;
        case 'is': return actual === value;
        case 'gt': return actual > value;
        case 'gte': return actual >= value;
        case 'lte': return actual <= value;
        default: throw new Error(`Unexpected PostgREST filter: ${key}=${filter}`);
      }
    });
  }
  const orderings = params.get('order')?.split(',') ?? [];
  result.sort((a, b) => {
    for (const ordering of orderings) {
      const [key, direction] = ordering.split('.');
      const comparison = String(a[key]).localeCompare(String(b[key]));
      if (comparison) return direction === 'desc' ? -comparison : comparison;
    }
    return 0;
  });
  const offset = Number(params.get('offset') ?? 0);
  // Deliberately truncate below the requested transaction page limit.
  result = result.slice(offset, offset + Math.min(2, Number(params.get('limit') ?? Infinity)));
  if (new Headers(init?.headers).get('accept') === 'application/vnd.pgrst.object+json') {
    if (result.length === 1) return Promise.resolve(new globalThis.Response(JSON.stringify(result[0])));
    return Promise.resolve(new globalThis.Response(JSON.stringify({ code: 'PGRST116', message: 'Expected one row' }), { status: 406 }));
  }
  return Promise.resolve(new globalThis.Response(JSON.stringify(result)));
}

let server: Server;
let baseUrl: string;
beforeAll(async () => {
  const app = express();
  app.use('/api', createStatsRouter());
  await new Promise<void>((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/creditCards`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
});

beforeEach(() => {
  // Still April 4 in Santiago, but already April 5 UTC, across a DST weekend.
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'], now: new Date('2026-04-05T02:59:59Z') });
  jest.mocked(getSupabaseAdmin).mockReturnValue(createClient('https://example.invalid', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: databaseFetch },
  }));
  queries.length = 0;
  rows = {
    credit_cards: [
      { id: cardId, user_id: owner, deleted_at: null },
      { id: otherCardId, user_id: 'another-user', deleted_at: null },
      { id: deletedCardId, user_id: owner, deleted_at: deleted },
    ],
    billing_periods: [],
    transactions: [],
  };
});

afterEach(() => {
  jest.useRealTimers();
});

async function getSpending(id = cardId, authenticated = true) {
  const response = await fetch(`${baseUrl}/${id}/stats/active-billing-cycle-spending`, {
    headers: authenticated ? { authorization: `Bearer ${owner}` } : {},
  });
  const text = await response.text();
  return { status: response.status, body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) as unknown : text };
}

it('requires authentication before looking up any data', async () => {
  expect(await getSpending(cardId, false)).toEqual({ status: 401, body: { message: 'Acceso no autorizado: Token no encontrado' } });
  expect(queries).toHaveLength(0);
});

it.each([otherCardId, deletedCardId, unknownCardId])('returns the same 404 for unavailable card %s', async (id) => {
  rows.billing_periods.push(period('hidden', { credit_card_id: id }));
  rows.transactions.push(movement('hidden', startDate, 900, 'CLP', { credit_card_id: id }));
  expect(await getSpending(id)).toEqual({ status: 404, body: { message: 'CreditCard no encontrada' } });
  expect(queries.map((url) => url.pathname)).toEqual(['/rest/v1/credit_cards']);
});

it('returns null and does not query movements when no nondeleted period covers Santiago today', async () => {
  rows.billing_periods.push(
    period('expired', { start_date: '2026-03-01', end_date: '2026-04-03' }),
    period('future', { start_date: '2026-04-05' }),
    period('deleted', { deleted_at: deleted }),
    period('other-card', { credit_card_id: otherCardId }),
  );
  expect(await getSpending()).toEqual({ status: 200, body: { period: null } });
  expect(queries.map((url) => url.pathname)).toEqual(['/rest/v1/credit_cards', '/rest/v1/billing_periods']);
});

it('includes the closing day and returns zero rather than null for an empty cycle', async () => {
  jest.setSystemTime(new Date('2026-04-07T03:59:59Z'));
  rows.billing_periods.push(period('active'));
  expect(await getSpending()).toEqual({ status: 200, body: { period: {
    id: 'active', startDate, endDate, daysToClose: 0, spentCLP: 0, spentUSD: 0,
  } } });
});

it('picks the latest active period deterministically and sums signed posting-date movements through the last page', async () => {
  rows.billing_periods.push(
    period('older', { start_date: '2026-04-01' }),
    period('tied', { end_date: '2026-04-07' }),
    period('future', { start_date: '2026-04-05' }),
    period('active'),
  );
  rows.transactions.push(
    movement('08', endDate, -0.02, 'USD'),
    movement('01', startDate, 100),
    movement('02', startDate, 0.1, 'USD'),
    movement('03', '2026-04-05', 0.2, 'Dolar'),
    movement('04', '2026-04-05', -30, 'CLP', { parent_transaction_id: 'prior-purchase' }),
    movement('05', endDate, 20),
    movement('06', '2026-04-03', 600, 'CLP', { id: 'prior-purchase' }),
    movement('07', '2026-04-07', -90, 'CLP', { parent_transaction_id: '01' }),
    movement('09', startDate, 1000, 'CLP', { credit_card_id: otherCardId }),
    movement('10', endDate, 800, 'CLP', { deleted_at: deleted }),
  );
  expect(await getSpending()).toEqual({ status: 200, body: { period: {
    id: 'active', startDate, endDate, daysToClose: 2, spentCLP: 90, spentUSD: 0.28,
  } } });
  const pages = queries.filter((url) => url.pathname.endsWith('/transactions')).map((url) => url.searchParams);
  expect(pages.map((page) => page.get('id'))).toEqual([null, 'gt.02', 'gt.04', 'gt.08']);
  for (const page of pages) {
    expect(Number(page.get('limit'))).toBeGreaterThan(2);
    expect(page.get('offset')).toBeNull();
    expect(page.get('order')).toBe('id.asc');
  }
});
