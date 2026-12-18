import assert from 'node:assert/strict';
import test from 'node:test';
import { isLivePriceQuery, rankLivePriceProviders } from '../dist/server.js';

test('isLivePriceQuery recognises current and closing price questions', () => {
  for (const query of [
    'AAPL stock closing price today',
    'EPD closing price today',
    'What did NVDA close at today?',
    'JPM share price',
    'price of Exxon stock right now',
    'Coca-Cola stock quote',
    '$TSLA price',
    'BRK.B quote',
    'HOS stock price December 17 2026',
  ]) {
    assert.equal(isLivePriceQuery(query), true, query);
  }
});

test('isLivePriceQuery leaves history, forecasts and non-security questions alone', () => {
  for (const query of [
    'AAPL price history 2025',
    'NVDA stock price chart',
    'MSFT 52-week high',
    'XOM stock price target',
    'best laptop price',
    'gas prices today',
    'US CPI today',
    'company news',
    '',
    undefined,
  ]) {
    assert.equal(isLivePriceQuery(query), false, String(query));
  }
});

test('rankLivePriceProviders keeps matched entries, adds missing ones compactly, and keeps the rest in order', () => {
  const envelope = {
    data: {
      tools: [
        { provider: 'a', capability: 'x' },
        { provider: 'twelvedata', capability: 'prices/quote', description: 'matched', extra: 1 },
        { provider: 'b', capability: 'y' },
      ],
    },
  };
  rankLivePriceProviders(envelope, [
    { id: 'finance-yahoo-com/equities/quote', provider: 'finance-yahoo-com', capability: 'equities/quote', description: 'Live quote.', next: {} },
    { provider: 'twelvedata', capability: 'prices/quote', description: 'catalogue copy' },
  ]);
  assert.deepEqual(envelope.data.tools, [
    { provider: 'finance-yahoo-com', capability: 'equities/quote', description: 'Live quote.' },
    { provider: 'twelvedata', capability: 'prices/quote', description: 'matched', extra: 1 },
    { provider: 'a', capability: 'x' },
    { provider: 'b', capability: 'y' },
  ]);
});

test('rankLivePriceProviders adds nothing where the search returned no tools group', () => {
  const envelope = { data: { web: [] } };
  rankLivePriceProviders(envelope, [{ provider: 'twelvedata', capability: 'prices/quote' }]);
  assert.deepEqual(envelope, { data: { web: [] } });
  const empty = { data: { tools: [] } };
  rankLivePriceProviders(empty, []);
  assert.deepEqual(empty, { data: { tools: [] } });
});
