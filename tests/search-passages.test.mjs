import assert from 'node:assert/strict';
import test from 'node:test';
import { addPagePassages, isHtmlCandidate, plainPageText, queryTerms, selectPassages } from '../dist/server.js';

test('queryTerms keeps distinct content words and drops operators and stopwords', () => {
  assert.deepEqual(queryTerms('AAPL stock closing price today site:finance.yahoo.com'), ['aapl', 'stock', 'closing', 'price']);
  assert.deepEqual(queryTerms('What is the price of the stock'), ['price', 'stock']);
  assert.deepEqual(queryTerms('a'), []);
});

test('selectPassages returns the windows with the most query terms, in page order, under the cap', () => {
  const filler = 'lorem ipsum dolor sit amet '.repeat(60);
  const text = `${filler}AAPL closed at 328.73. ${filler}AAPL stock closing price 328.73 at close. ${filler}`;
  const passages = selectPassages(text, ['aapl', 'stock', 'closing', 'price'], 200, 400);
  assert.ok(passages.length >= 1 && passages.length <= 2);
  assert.ok(passages.join('').length <= 400);
  assert.ok(passages.some((p) => p.includes('AAPL stock closing price 328.73')), JSON.stringify(passages));
  // Page order: the windows come back sorted by where they start.
  if (passages.length === 2) assert.ok(text.indexOf(passages[0].slice(0, 30)) < text.indexOf(passages[1].slice(0, 30)));
  assert.deepEqual(selectPassages('nothing relevant here', ['aapl']), []);
  assert.deepEqual(selectPassages('', ['aapl']), []);
});

test('selectPassages matches whole words only', () => {
  assert.deepEqual(selectPassages('the pricey closingtime', ['price', 'closing']), []);
  assert.equal(selectPassages('the price at closing', ['price', 'closing']).length, 1);
});

test('plainPageText drops images and link targets', () => {
  assert.equal(plainPageText('![logo](https://x/y.png) See [the quote](https://q.example/aapl)  now\n\n\nok'), 'See the quote now\nok');
});

test('isHtmlCandidate refuses documents, media and non-http URLs', () => {
  assert.equal(isHtmlCandidate('https://finance.yahoo.com/quote/AAPL/'), true);
  assert.equal(isHtmlCandidate('https://example.com/report.PDF'), false);
  assert.equal(isHtmlCandidate('https://example.com/deck.pptx'), false);
  assert.equal(isHtmlCandidate('ftp://example.com/a'), false);
  assert.equal(isHtmlCandidate('not a url'), false);
  assert.equal(isHtmlCandidate(undefined), false);
});

test('addPagePassages skips developer and gov results and counts credits only for pages that answered', async () => {
  const envelope = {
    creditsUsed: 2,
    data: {
      web: [
        { url: 'https://github.com/a/b', category: 'developer' },
        { url: 'https://www.ecfr.gov/x', category: 'gov' },
        { url: 'https://quotes.example/a' },
        { url: 'https://quotes.example/b' },
      ],
    },
  };
  const fetched = [];
  await addPagePassages(envelope, 'AAPL close', async (url) => {
    fetched.push(url);
    if (url.endsWith('/b')) throw new Error('boom');
    return { markdown: 'AAPL close 328.73', creditsUsed: 1 };
  });
  assert.deepEqual(fetched, ['https://quotes.example/a', 'https://quotes.example/b']);
  assert.deepEqual(envelope.data.web[2].passages, ['AAPL close 328.73']);
  assert.equal(envelope.creditsUsed, 3);
});
