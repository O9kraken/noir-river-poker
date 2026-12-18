'use strict';
const {gateway}=require('../server/gateway');
const {Store}=require('../server/store');
const {once}=require('node:events');
const {randomInt}=require('node:crypto');
const {io}=require('socket.io-client');
const assert=require('node:assert/strict');

// Only advisory locks and encrypted NOTIFY use Neon. Never read/write game
// tables here, even on production builds. Accounts exist in this test only.
async function run(){
  const lock=randomInt(100000000,2000000000);
  let state;
  const backend={kind:'memory',persist(v){state=structuredClone(v);},async load(){return structuredClone(state);},async flush(){},status(){return {kind:'memory'}}};
  const store=new Store(null,{backend});
  const a=store.register('AlphaTest','a-test-pass',{agree:true});
  const b=store.register('BetaTest','b-test-pass',{agree:true});
  await store.flush();
  const servers=[gateway({lock,testBackend:backend}),gateway({lock,testBackend:backend})];
  for(const s of servers){s.listen(0,'127.0.0.1');await once(s,'listening');}
  const base=i=>'http://127.0.0.1:'+servers[i].address().port;
  const login=async(i,token)=>{
    const socket=io(base(i),{path:'/api/club',addTrailingSlash:false,transports:['websocket'],reconnection:false,auth:{token},timeout:14000});
    return new Promise((resolve,reject)=>{socket.once('connect',()=>resolve(socket));socket.once('connect_error',reject);});
  };
  const request=async(s,event,p={})=>s.timeout(8000).emitWithAck(event,p);
  const response=await fetch(base(0)+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'AlphaTest',password:'a-test-pass'})});
  assert.equal(response.status,200);
  const one=await login(0,(await response.json()).token);
  const two=await login(1,b.token);
  const hello=await request(two,'hello');
  assert.ok(hello.ok && hello.tables.length>=5);
  const tableId='holdem-micro';
  assert.ok((await request(one,'table:sit',{tableId,seat:0,buyIn:1000})).ok);
  assert.ok(!(await request(two,'table:sit',{tableId,seat:0,buyIn:1000})).ok);
  assert.ok((await request(two,'table:sit',{tableId,seat:3,buyIn:1500})).ok);
  const me=await fetch(base(1)+'/api/me',{headers:{Authorization:'Bearer '+a.token}});
  assert.equal(me.status,200);
  assert.equal((await me.json()).balance,9000);
  const disconnected=once(two,'disconnect');
  one.disconnect();
  await disconnected;
  const three=await login(1,b.token);
  assert.ok((await request(three,'hello')).ok);
  three.disconnect();
  console.log('Club test passed: login, two instances, shared table, balance, reconnect.');
}
if(process.env.VERCEL_ENV==='production'){
  setTimeout(()=>{console.error('Club test timed out');process.exit(1);},55000);
  run().then(()=>process.exit(0),err=>{console.error('Club test failed',err.name,err.code,err.stack.split('\n').filter(x=>x.includes('verify-club')).slice(-3));process.exit(1);});
}
