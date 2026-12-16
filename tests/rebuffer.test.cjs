const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createRebuffer}=require('../main/gateway/rebuffer');
function fixture(){
  let now=0;
  const changes=[];
  const plan=createRebuffer(n=>changes.push(n),()=>now);
  function sample(t,waiting,overrides={}) {
    now=t;
    plan.state({time:60,duration:3600,buffered:0,waiting,...overrides});
  }
  return {changes,plan,sample};
}
test('仅连续耗尽缓冲后才延长恢复等待，恢复稳定即还原',()=>{
  const {changes,plan,sample}=fixture();
  plan.pause(false);
  sample(200,true);sample(600,true);sample(2000,false);sample(4600,false);
  assert.deepEqual(changes,[]);
  sample(5100,true);sample(5300,true);sample(10000,false);
  sample(16000,true);sample(19000,false);sample(22000,false,{buffered:13});
  assert.deepEqual(changes,[4,6,0]);
});
test('用户暂停、拖动、片尾及长等待不受弱网策略阻塞',()=>{
  const {changes,plan,sample}=fixture();
  function pair(start) {
    sample(start,true);sample(start+1000,false);sample(start+3000,true);
  }
  pair(0);
  assert.deepEqual(changes,[]);
  plan.pause(false);
  pair(5000);plan.reset();
  pair(12000);plan.pause(true);
  plan.pause(false);
  pair(21000);sample(34000,true);
  sample(35500,false);sample(37000,true,{time:3593});
  assert.deepEqual(changes,[4,0,4,0,4,0]);
});
test('间隔较长的孤立等待不提高缓冲目标，直播不参与',()=>{
  const {changes,plan,sample}=fixture();
  plan.pause(false);
  sample(0,true);sample(100,false);sample(31000,true);sample(31100,false);
  sample(32000,true,{duration:0});
  assert.deepEqual(changes,[]);
});
