// A local stand-in for Ethereum. NFT checks now fail loudly when no RPC
// provider answers, so the suite can't depend on public providers being up.
// Every wallet holds zero NFTs here; tests that need a holder mock it.
const http = require('http');

function answer({ id, method }) {
  const results = { eth_chainId: '0x1', eth_blockNumber: '0x1', eth_call: `0x${'0'.repeat(64)}` };
  return method in results
    ? { jsonrpc: '2.0', id, result: results[method] }
    : { jsonrpc: '2.0', id, error: { code: -32601, message: `fake RPC has no ${method}` } };
}

module.exports = async () => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = JSON.parse(body);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(Array.isArray(rpc) ? rpc.map(answer) : answer(rpc)));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  process.env.RPC_URL = `http://127.0.0.1:${server.address().port}`;
  return () => server.close();
};
