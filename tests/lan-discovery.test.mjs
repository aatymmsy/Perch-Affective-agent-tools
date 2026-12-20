import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, hash } from '../src/store.mjs';
import { SyncService } from '../src/sync.mjs';

test('LAN discovery authenticates paired address recovery; no secrets or save data are advertised', async t => {
  const root=mkdtempSync(join(tmpdir(),'meiju-discovery-')), store=new Store(root);
  const sync=new SyncService(store,{discoveryPort:0});await sync.start(0);
  t.after(async()=>{await sync.stop();store.close();rmSync(root,{recursive:true,force:true});});
  const originalId=sync.serverId;
  const pair=await (await fetch(`http://127.0.0.1:${sync.port}/v1/pair`,{method:'POST',body:JSON.stringify({code:sync.pin.code})})).json();
  const query=async(deviceId)=>{
    const socket=dgram.createSocket('udp4');const nonce=randomBytes(16).toString('hex');
    try{return await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error('Discovery timeout')),1500);
      socket.once('message',bytes=>{clearTimeout(timer);resolve({nonce,reply:JSON.parse(bytes)});});
      socket.send(Buffer.from('null'),sync.discovery.address().port,'127.0.0.1');
      socket.send(Buffer.from(JSON.stringify({protocol:'meiju-lan-v1',nonce,deviceId})),sync.discovery.address().port,'127.0.0.1');
    });}finally{socket.close();}
  };
  const {nonce,reply}=await query(pair.deviceId);
  assert.equal(reply.serverId,pair.serverId);assert.equal(reply.port,sync.port);
  assert.equal(reply.proofs['127.0.0.1'],createHmac('sha256',hash(pair.token)).update(`${nonce}:${reply.serverId}:127.0.0.1:${reply.port}`).digest('hex'));
  assert(!JSON.stringify(reply).includes(pair.token));assert(!JSON.stringify(reply).includes(sync.pin?.code || 'unused-secret'));
  assert.deepEqual(Object.keys(reply).sort(),['nonce','port','proofs','protocol','serverId']);
  await sync.stop();await sync.start(0);assert.equal(sync.serverId,originalId);
  const unknown=await query('unpaired');assert.deepEqual(unknown.reply.proofs,{});
  const url=`http://127.0.0.1:${sync.port}/v1/connection`;
  assert.equal((await fetch(url)).status,401);
  const info=await (await fetch(url,{headers:{Authorization:`Bearer ${pair.token}`}})).json();
  assert.deepEqual(info,{connected:true,serverId:originalId,deviceId:pair.deviceId});
  sync.revoke(pair.deviceId);assert.equal((await fetch(url,{headers:{Authorization:`Bearer ${pair.token}`}})).status,401);
  await sync.stop();await sync.start(0);
  assert.deepEqual((await query({malformed:'deviceId'})).reply.proofs,{});
});
