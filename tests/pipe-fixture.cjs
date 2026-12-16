'use strict';
const transport=require('../lib/transport');
const {once}=require('node:events');
const {Readable}=require('node:stream');
async function listen(server,origin=transport.ENGINE) {
  server.listen(transport.socketPath(origin));
  await once(server,'listening');
  return origin;
}
function fetch(url,{body,...opts}={}) {
  if (!transport.socketPath(url)) throw Error('Test expected an application pipe');
  return new Promise((resolve,reject)=>{
    const req=transport.request(url,opts,res=>{
      const stream=[204,304].includes(res.statusCode)?null:Readable.toWeb(res,{strategy:{highWaterMark:1}});
      if (!stream) res.resume();
      resolve(new Response(stream,{status:res.statusCode,headers:res.headers}));
    });
    req.once('error',reject);
    req.end(body);
  });
}
module.exports={listen,fetch,base:transport.GATEWAY};
