const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {EventEmitter}=require('node:events');
const {stream}=require('../backend/baidu-range.cjs');
function fixture(key) {
  const headers={};
  const req={method:'GET',url:'/spider/muou/3/proxy/baidu/session',headers:{range:'bytes=0-7'}};
  const reply={raw:new EventEmitter(),header(k,v){headers[k]=v;},code(v){this.status=v;return this;},send(v){return v||this.status;}};
  const source=Buffer.from('1a45dfa300010203','hex');
  let body,options;
  const client={async get(url,opts){
    options=opts;
    body=new PassThrough();
    body.end(source);
    return {data:body,status:206,headers:{'content-range':'bytes 0-7/100','content-length':'8',etag:'v1'},...client.override};
  }};
  const run=(url='https://media.baidupcs.com/file')=>stream(client,req,reply,url,{key},()=> 'legacy');
  return {headers,req,reply,source,client,run,get body(){return body;},get options(){return options;}};
}
test('真实字节范围、视频头回放、连接复用及版本一致性',async()=>{
  const x=fixture('good');
  const first=await x.run();
  assert.deepEqual(first.read(),x.source);
  assert.equal(x.options.maxRedirects,0);
  const pool=x.options.httpsAgent;
  x.req.headers.range='bytes=7-14';
  x.client.override={headers:{'content-range':'bytes 7-14/100','content-length':'8',etag:'v1'}};
  const next=await x.run();
  assert.equal(x.options.httpsAgent,pool);
  assert.equal(x.options.headers.Range,'bytes=7-14');
  assert.equal(next.read().length,8);
  x.client.override.headers.etag='v2';
  assert.equal(await x.run(),412);
  assert(x.body.destroyed);
});
test('非百度、开放区间、未知文件、非 MKV 与错误区间保留原有读取方式',async()=>{
  const x=fixture('urls');
  assert.equal(await x.run('https://baidupcs.com.other.invalid/'),'legacy');
  x.req.headers.range='bytes=0-';
  assert.equal(await x.run(),'legacy');
  x.req.headers.range='bytes=9-16';
  assert.equal(await x.run(),'legacy');
  assert(!x.body);
  const invalid=fixture('invalid');
  invalid.source.fill(0);
  assert.equal(await invalid.run(),'legacy');
  assert(invalid.body.destroyed);
  const wrong=fixture('offset');
  wrong.client.override={headers:{'content-range':'bytes 1-8/100','content-length':'8'}};
  assert.equal(await wrong.run(),'legacy');
});
test('限流直接上报，取消读取时及时释放上游',async()=>{
  const x=fixture('limit');
  x.client.override={status:429};
  assert.equal(await x.run(),429);
  assert(x.body.destroyed);
  const y=fixture('abort');
  await y.run();
  y.reply.raw.emit('close');
  assert(y.options.signal.aborted);
  assert(y.body.destroyed);
});
