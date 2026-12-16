'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createSender}=require('../main/shared-texture');

function fixture() {
  const events=[],imports=[];
  const wc={mainFrame:{},isDestroyed:()=>false};
  const native={
    import(handle,fn) {
      const local=Buffer.alloc(8);
      local.writeBigUInt64LE(BigInt(handle));
      try{return fn(local);} finally {events.push('handle-closed');}
    },
    close(){events.push('source-closed');}
  };
  const sharedTexture={
    importSharedTexture(opts) {
      imports.push(opts);
      return {release(){events.push('released');}};
    },
    async sendSharedTexture({frame},id,serial) {
      assert.equal(frame,wc.mainFrame);
      assert.equal(id,'test');
      events.push('send-'+serial);
    }
  };
  const sender=createSender({wc,sharedTexture,pid:1,id:'test',openSource:()=>native,
    retire:n=>events.push('retired-'+n),fail:()=>events.push('failed')});
  return {sender,events,imports,sharedTexture};
}
const frame=serial=>({serial,handle:0x1234,width:3840,height:2160});
test('共享纹理等 GPU 释放后才可复用，乱序和重复回调只归还各自帧',async()=>{
  const {sender,events,imports}=fixture();
  await sender.send(frame(1));
  await sender.send(frame(2));
  assert.equal(imports[0].textureInfo.handle.ntHandle.readBigUInt64LE(),0x1234n);
  assert.deepEqual(imports[0].textureInfo.codedSize,{width:3840,height:2160});
  assert.deepEqual(events,['handle-closed','send-1','released','handle-closed','send-2','released']);
  imports[1].allReferencesReleased();
  imports[1].allReferencesReleased();
  imports[0].allReferencesReleased();
  assert.deepEqual(events.slice(6),['retired-2','retired-1']);
  sender.close();
});
test('关闭后忽略迟到的释放信号，句柄只清理一次',async()=>{
  const {sender,events,imports}=fixture();
  await sender.send(frame(1));
  sender.close();sender.close();
  imports[0].allReferencesReleased();
  await sender.send(frame(2));
  assert.deepEqual(events,['handle-closed','send-1','released','source-closed']);
});
test('导入或投递失败释放本地资源并触发一次回退',async()=>{
  for(const method of ['importSharedTexture','sendSharedTexture']){
    const {sender,events,sharedTexture}=fixture();
    sharedTexture[method]=()=>{throw Error('injected');};
    await sender.send(frame(1));
    await sender.send(frame(2));
    assert.deepEqual(events,['handle-closed',...(method==='sendSharedTexture'?['released']:[]),'source-closed','failed']);
  }
});
test('非法纹理和超出四帧的在途数据均不进入 GPU 导入接口',async()=>{
  for(const invalid of [{width:3841},{height:0},{serial:-1},{handle:NaN}]){
    const {sender,events,imports}=fixture();
    await sender.send({...frame(1),...invalid});
    assert.equal(imports.length,0);
    assert.deepEqual(events,['failed']);
  }
  const {sender,events,imports}=fixture();
  for(let i=1;i<=5;i++)await sender.send(frame(i));
  assert.equal(imports.length,4);
  assert.equal(events.at(-1),'failed');
});
