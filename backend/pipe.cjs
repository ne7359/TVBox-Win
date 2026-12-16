'use strict';
// Keep the bundled Fastify routes and lifecycle, replace its listener only.
const http = require('node:http');
const pipe = process.env.TVBOX_ENGINE_PIPE;
if (!/^(\\\\\.\\pipe\\TVBoxWin-[\da-f-]{36}-engine|\/tmp\/TVBoxWin-[\da-f-]{36}-engine)$/.test(pipe)) throw Error('Invalid engine pipe');
process.env.CATVOD_DISABLE_AUTOSTART = '1';
globalThis.catServerFactory = handler => {
  const server = http.createServer(handler);
  server.listen = (...args) => {
    const cb = args.at(-1);
    return http.Server.prototype.listen.call(server, pipe, ...(typeof cb === 'function' ? [cb] : []));
  };
  return server;
};
const engine = require('./index.js');
process.once('disconnect', () => {
  setTimeout(() => process.exit(), 1500).unref();
  engine.stop().finally(() => process.exit());
});
engine.start().catch(error => { console.error(error); process.exit(1); });
