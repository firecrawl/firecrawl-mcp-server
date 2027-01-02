// Preloaded into a server under test: sends its https requests and fetches to
// the local API at CLOUD_STUB_PORT, with the URL it asked for in a header.
import http from 'node:http';
import https from 'node:https';

const port = process.env.CLOUD_STUB_PORT;
const realFetch = globalThis.fetch;

// The server reads .env from its working directory.
process.chdir(process.env.CLOUD_STUB_CWD);

globalThis.fetch = (input, init) => {
  const url = new URL(input);
  return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, {
    ...init,
    headers: { ...init?.headers, 'x-requested-url': url.href },
  });
};

https.request = (options, onResponse) =>
  http.request(
    {
      method: options.method,
      path: options.path,
      hostname: '127.0.0.1',
      port,
      headers: { ...options.headers, 'x-requested-url': `https://${options.hostname}${options.path}` },
    },
    onResponse
  );
