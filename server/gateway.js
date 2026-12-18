'use strict';
const {Client} = require('pg');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const {once} = require('node:events');
const {WebSocket, WebSocketServer} = require('ws');
const {createServer} = require('./index');
const {PgBackend} = require('./persist');
const {Store} = require('./store');
const id = () => crypto.randomBytes(12).toString('hex');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

// NOTIFY payloads are visible to other DB sessions. Authenticate and encrypt
// each message, and send all parts in a single ordered query below 8 KB/part.
function channel(db, key, receive) {
  const partial = new Map();
  db.on('notification', ({channel, payload}) => {
    try {
      if (!payload || payload.length > 7900) return;
      const [uuid, index, count, part] = payload.split(':');
      if (!/^[a-f0-9]{24}$/.test(uuid) || !(+count >= 1 && +count <= 2000)) return;
      if (index === '0') {
        if (partial.size >= 128) partial.delete(partial.keys().next().value);
        partial.set(uuid, []);
      }
      const parts = partial.get(uuid);
      if (!parts || parts.length !== +index) return;
      parts.push(part);
      if (parts.length !== +count) return;
      partial.delete(uuid);
      const data = Buffer.from(parts.join(''),'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      decipher.setAAD(Buffer.from(channel + uuid));
      decipher.setAuthTag(data.subarray(12,28));
      const obj = JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString());
      if (Math.abs(Date.now()-obj.at)<20000 && /^[a-f0-9]{24}$/.test(obj.from)) receive(obj);
    } catch { /* Ignore unauthenticated messages. */ }
  });
  return (dest, obj) => {
    const uuid = id(), iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm',key,iv);
    cipher.setAAD(Buffer.from(dest + uuid));
    const bytes = Buffer.concat([cipher.update(JSON.stringify({...obj,at:Date.now()})),cipher.final()]);
    const parts = Buffer.concat([iv,cipher.getAuthTag(),bytes]).toString('base64').match(/.{1,7200}/g);
    return db.query('SELECT pg_notify($1, p) FROM unnest($2::text[]) AS p',[dest,parts.map((p,i)=>uuid+':'+i+':'+parts.length+':'+p)]);
  };
}

async function startClub(db, testBackend) {
  // The advisory lock and every persistence write use the SAME direct session.
  // Losing the session fences off the old process, even during failover.
  const pg = new PgBackend({query:(...a)=>db.query(...a),connect:async()=>({
    query:(...a)=>db.query(...a), release(){}
  })});
  pg.init = async()=>{}; // use existing tables; never provision an empty club
  const backend = testBackend || pg;
  const data = await backend.load();
  if (!data || !Object.keys(data.users).length) throw Error('Missing club data');
  const adminNames = (process.env.ADMIN_NAMES||'').split(',').map(n=>n.trim()).filter(Boolean);
  const store = new Store(null,{backend,initialData:data,adminNames});
  await store.flush();
  const game = createServer({store,adminNames});
  game.app.set('trust proxy',1);
  // Internal HTTP/Engine.IO adapter, never reachable outside this process.
  const tcp = net.createServer(s=>game.server.emit('connection',s));
  tcp.listen(0,'127.0.0.1');
  await once(tcp,'listening');
  const port = tcp.address().port;
  const sockets = new Map();
  return {
    async request({method,path,headers,body}) {
      const reply = await new Promise((resolve,reject)=>{
        const req = http.request({host:'127.0.0.1',port,method,path,headers,agent:false}, res=>{
          const chunks=[];
          res.on('data',c=>chunks.push(c));
          res.on('error',reject);
          res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('base64')}));
        });
        req.on('error',reject);
        req.setTimeout(12000,()=>req.destroy(Error('timeout')));
        req.end(Buffer.from(body,'base64'));
      });
      if (method!=='GET') await store.flush();
      return reply;
    },
    open(sid, emit) {
      if (sockets.has(sid)) return;
      const socket = new WebSocket('ws://127.0.0.1:'+port+'/socket.io/?EIO=4&transport=websocket',{perMessageDeflate:false});
      sockets.set(sid,socket);
      socket.on('message',(buf,binary)=>emit({op:'msg',data:buf.toString('base64'),binary}));
      socket.on('close',()=>{sockets.delete(sid);emit({op:'end'});});
      socket.on('error',()=>socket.terminate());
    },
    input(sid, msg) {
      const s = sockets.get(sid);
      if (!s) return;
      if (msg.op==='end') s.terminate();
      else if (msg.op==='msg' && s.readyState===1) s.send(Buffer.from(msg.data,'base64'),{binary:msg.binary});
    },
    async stop() {
      tcp.close();
      for(const s of sockets.values())s.terminate();
      await game.shutdown();
    }
  };
}

// One coordinator per live group of connections. A fresh request can either
// acquire leadership or forward to the current owner. No mutation is retried.
function gateway(options={}) {
  const lock = options.lock || 77192544;
  const prefix = 'nr'+lock+'_';
  const hub = prefix+'hub';
  const key = Buffer.from(process.env.RELAY_KEY||'','hex');
  const connectionString = process.env.DATABASE_URL;
  let local = null;
  async function join(onEvent, onFailure) {
    if(key.length!==32 || !connectionString || !process.env.ADMIN_NAMES)throw Error('Missing production settings');
    const uid = id();
    let closed=false, leader=false, game, heartbeat, lastPong=Date.now(), ready=false;
    let db, send, owner, openDone, detached=false;
    const members = new Map();
    const fail=()=>{ if (!closed){onFailure();void leave();} };
    async function handle(msg, reply) {
      if (closed || !game) return;
      const sid = msg.from;
      switch(msg.op){
        case 'hi':reply({op:'ready'});break;
        case 'beat':reply({op:'alive'});break;
        case 'http':{
          try {reply({op:'reply',result:await game.request(msg.request)});}
          catch {reply({op:'end'});}
          break;
        }
        case 'open':members.set(sid,reply);game.open(sid,m=>{if(m.op==='end')members.delete(sid);reply(m);});break;
        case 'end':members.delete(sid);game.input(sid,msg);break;
        case 'msg':game.input(sid,msg);break;
      }
    }
    function incoming(msg) {
      if(closed)return;
      if(leader && msg.from!==uid && (!msg.to || msg.to===uid)){
        void handle(msg,m=>{if(!closed || m.op==='end')send(prefix+msg.from,{...m,from:uid}).catch(fail);});
        return;
      }
      if (msg.op==='ready' && !owner){owner=msg.from;ready=true;lastPong=Date.now();return;}
      if(msg.from!==owner)return;
      if(msg.op==='alive'){lastPong=Date.now();return;}
      if(msg.op==='end'){fail();return;}
      onEvent(msg);
    }
    function dispatch(msg) {
      if(closed)return;
      const packet={...msg,from:uid,to:owner};
      if(leader || openDone) return (leader ? handle : openDone.handle)(packet, m=>{
        if(closed||detached)return;
        if(m.op==='end')fail();else onEvent(m);
      });
      return send(hub,packet).catch(fail);
    }
    async function leave(){
      if(closed)return;
      closed=true;
      if(leader)for(const [sid,reply] of members)if(sid!==uid)reply({op:'end'});
      clearInterval(heartbeat);
      if(leader) {
        if(local?.uid===uid)local=null;
        try {if(game)await game.stop();}catch{}
      } else if(openDone){
        await openDone.handle({from:uid,op:'end'},()=>{});
        openDone.clients.delete(fail);
        if(!openDone.clients.size && openDone.detached)await openDone.retire();
      } else if(ready && send) {
        await send(hub,{from:uid,to:owner,op:'end'}).catch(()=>{});
      }
      if (db)await db.end().catch(()=>{});
    }
    try {
      if(local){
        openDone=local;
        openDone.clients.add(fail);
        return {dispatch,leave};
      }
      const url=new URL(connectionString);
      if(url.hostname.split('.')[0].endsWith('-pooler'))throw Error('Session connection required');
      if(url.hostname.endsWith('.neon.tech'))url.searchParams.set('sslmode','verify-full');
      db=new Client({connectionString:url.href,connectionTimeoutMillis:6000,keepAlive:true,query_timeout:10000});
      db.on('error',fail);db.on('end',fail);
      await db.connect();
      const query=db.query.bind(db);
      let pending=Promise.resolve();
      db.query=(...args)=>{
        const result=pending.then(()=>query(...args));
        pending=result.catch(()=>{});
        return result;
      };
      await db.query("SET idle_session_timeout='12s'; SET idle_in_transaction_session_timeout='12s'; LISTEN "+prefix+uid);
      send=channel(db,key,incoming);
      for(let i=0;!ready && i<28;i++){
        const {rows}=await db.query('SELECT pg_try_advisory_lock($1::bigint) AS acquired',[lock]);
        if(rows[0].acquired){
          leader=true;
          await db.query('LISTEN '+hub);
          game=await startClub(db,options.testBackend);
          if(closed){await game.stop();throw Error('Session lost');}
          local={uid,handle,clients:new Set(),retire:leave,detached:false};
          const clients=local.clients;
          const retire=leave;
          const release=async()=>{
            if(local?.uid===uid)local=null;
            for(const notify of clients)notify();
            await retire();
          };
          db.on('error',()=>void release());db.on('end',()=>void release());
          heartbeat=setInterval(()=>db.query('SELECT 1').catch(()=>void release()),3000);
          heartbeat.unref();
          return {dispatch,leave:async()=>{
            if(detached)return;
            detached=true;
            if(local?.uid===uid && clients.size){
              local.detached=true;
              members.delete(uid);
              game.input(uid,{op:'end'});
              return;
            }
            await release();
          }};
        }
        await send(hub,{op:'hi',from:uid});
        for(let n=0;n<10&&!ready;n++)await pause(40);
      }
      if(!ready||closed)throw Error('Club unavailable');
      heartbeat=setInterval(()=>{
        if(Date.now()-lastPong>9500)fail();else void dispatch({op:'beat'});
      },3000);
      heartbeat.unref();
      return {dispatch,leave};
    }catch(e){await leave();throw e;}
  }

  const server = http.createServer(async(req,res)=>{
    const path=req.url;
    if(path==='/api/club'){
      res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'}).end('{"transport":"websocket"}');return;
    }
    res.setHeader('Cache-Control','private, no-store');
    if(!/^\/(?:api\/(?:me|leaderboard|login|register|logout|avatar|admin\/(?:backup|restore))|avatar\/[a-zA-Z0-9_-]+)(?:\?|$)/.test(path)){
      res.writeHead(404).end();return;
    }
    const chunks=[];
    let size=0, session, timer;
    try{
      for await(const chunk of req){
        size+=chunk.length;
        if(size>4400000){res.writeHead(413).end();return;}
        chunks.push(chunk);
      }
      const headers={'x-forwarded-for':String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim()};
      for(const name of ['authorization','content-type'])if(req.headers[name])headers[name]=req.headers[name];
      const request={method:req.method,path,headers,body:Buffer.concat(chunks).toString('base64')};
      let accept,reject;
      const response=new Promise((a,b)=>{accept=a;reject=b;});
      response.catch(()=>{});
      session=await join(m=>{if(m.op==='reply')accept(m.result);},()=>reject(Error('lost')));
      timer=setTimeout(()=>reject(Error('timeout')),18000);
      await session.dispatch({op:'http',request});
      const result=await response;
      clearTimeout(timer);
      await session.leave();
      for(const name of ['content-type','content-disposition','content-security-policy','x-content-type-options']){
        if(result.headers[name])res.setHeader(name,result.headers[name]);
      }
      res.writeHead(result.status).end(Buffer.from(result.body,'base64'));
    }catch(e){
      console.error('Club unavailable',e.code||e.name);
      if(!res.headersSent)res.writeHead(503,{'Content-Type':'application/json','Retry-After':'3'}).end(JSON.stringify({error:'Сервер переподключается. Повторите через несколько секунд.'}));
    }finally{clearTimeout(timer);if(session)await session.leave();}
  });
  const wss=new WebSocketServer({noServer:true,maxPayload:100000,perMessageDeflate:false});
  server.on('upgrade',(req,socket,head)=>{
    const url=new URL(req.url,'https://localhost');
    if(!/^\/api\/club\/?$/.test(url.pathname)||url.searchParams.get('EIO')!=='4'||url.searchParams.get('transport')!=='websocket'){
      socket.destroy();return;
    }
    if(req.headers.origin && req.headers.origin!=='https://'+req.headers.host && !options.testBackend){socket.destroy();return;}
    wss.handleUpgrade(req,socket,head,async ws=>{
      let session;
      ws.on('error',()=>ws.terminate());
      ws.on('close',()=>{if(session)void session.leave();});
      ws.on('message',(data,binary)=>{
        if(session)void session.dispatch({op:'msg',data:data.toString('base64'),binary});
      });
      try{
        session=await join(m=>{
          if(m.op==='msg' && ws.readyState===1)ws.send(Buffer.from(m.data,'base64'),{binary:m.binary});
        },()=>ws.terminate());
        if(ws.readyState!==1){await session.leave();return;}
        await session.dispatch({op:'open'});
      }catch(e){console.error('Club connection failed',e.code||e.name);ws.terminate();}
    });
  });
  return server;
}
module.exports={gateway};
