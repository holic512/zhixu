import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer,type AddressInfo} from 'node:net';
import test,{type TestContext} from 'node:test';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import type {TokenCreated} from '../shared/api-types.js';
import {MCP_PATH} from '../shared/contracts.js';
import {ocsConfig} from '../server/app.js';
import {storeQuestion} from '../server/modules/questions.js';
import {prepare} from '../server/search.js';
import {workspace} from './support/workspace.js';

const name='query_question';
const initialize={jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'zhixu-test',version:'1.0.0'}}};
function structured(result:Awaited<ReturnType<Client['callTool']>>){
 assert.notEqual(result.isError,true,JSON.stringify(result.content));
 assert(result.structuredContent);
 return result.structuredContent as Record<string,unknown>;
}

test('MCP over HTTP: both protocol eras, shared query accounting and credential security',{timeout:120000},async t=>{
 const logs:string[]=[];
 for(const level of ['info','warn','error'] as const)t.mock.method(console,level,(...fields:unknown[])=>{logs.push(fields.join(' '));});
 let aiCalls=0;
 const host='127.0.0.1',socket=createServer().listen(0,host);
 await once(socket,'listening');
 const {port}=socket.address() as AddressInfo;
 await new Promise<void>(resolve=>socket.close(()=>resolve()));
 const origin=`http://${host}:${port}`;
 const f=await workspace({origin,transport:async()=>{aiCalls++;return {choices:[{message:{content:'{"answer":"o2"}'}}]};}});
 t.after(()=>f.close());
 const {app,pool,request}=f;
 const url=new URL(MCP_PATH,await app.listen({host,port}));
 const q={title:'MCP 本地题: 水的化学式是什么?',type:'single' as const,options:['H₂O','CO₂'],course:'化学题库'};
 await storeQuestion(pool,prepare(q),'H₂O');

 const auth=(token:string)=>({authorization:`Bearer ${token}`});
 async function connect(context:TestContext,token:string,mode:'legacy'|{pin:string}='legacy'){
  const client=new Client({name:'zhixu-test',version:'1.0.0'},{versionNegotiation:{mode}});
  context.after(()=>client.close());
  await client.connect(new StreamableHTTPClientTransport(url,{requestInit:{headers:auth(token)}}));
  return client;
 }
 async function handshake(headers:Record<string,string>,body:unknown=initialize){
  const response=await fetch(url,{method:'POST',headers:{accept:'application/json, text/event-stream','content-type':'application/json',...headers},body:JSON.stringify(body)});
  return {status:response.status,headers:response.headers,body:await response.text()};
 }
 async function state(id:string){
  return (await pool.query(`SELECT u.balance,u.frozen,t.day_count,t.minute_count,t.last_used,
   (SELECT count(*)::int FROM query_events e WHERE e.token_id=t.id) AS events
   FROM api_tokens t JOIN users u ON t.user_id=u.id WHERE t.id=$1`,[id])).rows[0];
 }

 await t.test('discovery is free; legacy and modern calls share Web and OCS history, balance and limits',async t=>{
  const member=await f.signup('mcp-member');
  const created=await request('POST','/api/workspace/tokens',{name:'MCP credential',daily_limit:5,rpm:30},member.headers);
  assert.equal(created.statusCode,201,created.body);
  const credential=created.json<TokenCreated>();
  assert.equal(credential.mcpUrl,`${origin}${MCP_PATH}`);
  assert.deepEqual(credential.config,ocsConfig(origin,credential.token));
  const before=await state(credential.id);
  assert.equal(before.day_count,0);assert.equal(before.last_used,null);

  const legacy=await connect(t,credential.token),modern=await connect(t,credential.token,{pin:'2026-07-28'});
  for(const client of [legacy,modern]){
   const listing=await client.listTools();
   assert.deepEqual(listing.tools.map(tool=>tool.name),[name]);
   assert.deepEqual(listing.tools[0].inputSchema.required,['title']);
  }
  const handshakeResult=await handshake({...auth(credential.token),origin});
  assert.equal(handshakeResult.status,200,handshakeResult.body);
  assert.equal(handshakeResult.headers.get('mcp-session-id'),null);
  assert.match(handshakeResult.headers.get('content-type')??'',/^text\/event-stream/);
  assert.match(handshakeResult.headers.get('cache-control')??'',/no-store/);
  assert.match(handshakeResult.body,/"protocolVersion":"2025-11-25"/);
  const optional=await fetch(url,{headers:{...auth(credential.token),accept:'text/event-stream','MCP-Protocol-Version':'2025-11-25'}});
  assert.equal(optional.status,405);await optional.text();
  assert.deepEqual(await state(credential.id),before);

  const local=await legacy.callTool({name,arguments:q});
  const localResult=structured(local);
  assert.match(String(localResult.eventId),/^\d+$/);
  assert.deepEqual(localResult,{code:1,question:q.title,answer:'H₂O',source:'本地题库',eventId:localResult.eventId});
  assert.deepEqual(local.content,[{type:'text',text:JSON.stringify(localResult)}]);
  assert.equal(aiCalls,0);
  const first=await state(credential.id);
  assert.deepEqual([first.balance,first.frozen,first.day_count,first.minute_count,first.events],[before.balance-1,0,1,1,1]);
  assert(first.last_used);

  const provider=await request('POST','/api/admin/providers',{name:'MCP AI',kind:'ai',enabled:true,priority:1,timeout_ms:1000,config:{baseUrl:'https://fixture.example/v1',apiKey:'private-mcp-test-key',model:'fixture'}});
  assert.equal(provider.statusCode,201,provider.body);
  const ai=structured(await modern.callTool({name,arguments:{title:'MCP AI 题：19+23等于几？',type:'single',options:'41\n42'}}));
  assert.deepEqual([ai.code,ai.answer,ai.source],[1,'42','MCP AI']);
  assert.equal(aiCalls,1);
  assert.equal((await request('DELETE',`/api/admin/providers/${provider.json().id}`)).statusCode,200);

  const miss=structured(await modern.callTool({name,arguments:{title:'MCP 缺失题：数据库没有这道题'}}));
  assert.deepEqual([miss.code,miss.answer,miss.source],[0,null,null]);
  assert.match(String(miss.message),/没有启用的 AI/);
  const afterMiss=await state(credential.id);
  assert.deepEqual([afterMiss.balance,afterMiss.frozen,afterMiss.day_count,afterMiss.events],[before.balance-2,0,3,3]);

  const web=await request('POST','/api/workspace/query',{...q,tokenId:credential.id},member.headers);
  assert.equal(web.statusCode,200,web.body);assert.equal(web.json().code,1);
  const ocs=await app.inject({method:'POST',url:'/api/ocs/query',headers:auth(credential.token),payload:q});
  assert.equal(ocs.statusCode,200,ocs.body);assert.equal(ocs.json().code,1);
  const limited=await modern.callTool({name,arguments:q});
  assert.equal(limited.isError,true);
  assert.match(JSON.stringify(limited.content),/429.*每日额度/);
  const final=await state(credential.id);
  assert.deepEqual([final.balance,final.frozen,final.day_count,final.events],[before.balance-4,0,5,5]);

  const history=(await request('GET','/api/workspace/query-events',undefined,member.headers)).json();
  const hit=history.items.find((event:{id:string})=>event.id===localResult.eventId);
  assert.deepEqual([hit.user_id,hit.token_id,hit.status,hit.question_snapshot.course],[member.id,credential.id,'hit',q.course]);
  const missed=history.items.find((event:{id:string})=>event.id===miss.eventId);
  assert.equal(missed.status,'miss');
  const ledger=(await request('GET','/api/workspace/credits',undefined,member.headers)).json();
  assert(ledger.items.some((item:{event_id:string;amount:number})=>item.event_id===localResult.eventId&&item.amount===-1));
  assert(!ledger.items.some((item:{event_id:string})=>item.event_id===miss.eventId));
  assert(!logs.some(line=>line.includes(credential.token)),'MCP 日志不应包含凭证明文');
  assert(!logs.some(line=>line.startsWith('[admin.action]')&&line.includes(`"route":"${MCP_PATH}"`)),'MCP 请求体不应写入管理审计日志');
 });

 await t.test('invalid input and insufficient credits do not use a credential',async t=>{
  const member=await f.signup('mcp-no-credits');
  const credential=await f.token(member.id);
  const balance=(await state(credential.id)).balance;
  const adjusted=await request('POST',`/api/admin/users/${member.id}/credits`,{amount:-balance,reason:'测试无可用积分'});
  assert.equal(adjusted.statusCode,200,adjusted.body);
  const before=await state(credential.id);
  const client=await connect(t,credential.token,{pin:'2026-07-28'});
  assert.equal((await client.listTools()).tools.length,1);
  const invalid=await client.callTool({name,arguments:{title:'   ',type:'single'}});
  assert.equal(invalid.isError,true);
  assert.match(JSON.stringify(invalid.content),/Input validation error.*title/);
  const rejected=await client.callTool({name,arguments:q});
  assert.equal(rejected.isError,true);
  assert.match(JSON.stringify(rejected.content),/402.*积分不足/);
  assert.deepEqual(await state(credential.id),before);
 });

 await t.test('preflight enforces bearer authentication, lifecycle, Origin and the original Host',async()=>{
  const member=await f.signup('mcp-access');
  const credential=await f.token(member.id);
  const before=await state(credential.id);
  const noAuth=await handshake(f.headers,{...initialize,token:credential.token});
  assert.equal(noAuth.status,401);assert.match(noAuth.headers.get('www-authenticate')??'',/^Bearer /);
  assert.equal((await handshake(auth('invalid-token'))).status,401);
  assert.equal((await handshake({...auth(credential.token),origin:'https://other.example'})).status,403);
  const wrongHost=await app.inject({method:'POST',url:MCP_PATH,headers:{...auth(credential.token),host:'other.example','x-forwarded-host':url.host},payload:initialize});
  assert.equal(wrongHost.statusCode,403);
  assert.equal((await request('PUT',`/api/admin/users/${member.id}`,{username:'mcp-access',role:'user',disabled:true})).statusCode,200);
  assert.equal((await handshake(auth(credential.token))).status,403);
  assert.equal((await request('PUT',`/api/admin/users/${member.id}`,{username:'mcp-access',role:'user',disabled:false})).statusCode,200);
  assert.equal((await request('POST',`/api/admin/users/${member.id}/password`,{password:'replacement-password888'})).statusCode,200);
  assert.equal((await handshake(auth(credential.token))).status,403);
  assert.equal((await request('DELETE',`/api/admin/users/${member.id}`)).statusCode,200);
  assert.equal((await handshake(auth(credential.token))).status,401);
  assert.deepEqual(await state(credential.id),before);

  const revoked=await f.token();
  assert.equal((await request('POST',`/api/admin/tokens/${revoked.id}/revoke`,{})).statusCode,200);
  assert.equal((await handshake(auth(revoked.token))).status,401);
  const expired=await request('POST','/api/admin/tokens',{name:'Expired test credential',expires_at:'2000-01-01T00:00:00.000Z'});
  assert.equal(expired.statusCode,201,expired.body);
  assert.equal((await handshake(auth(expired.json<TokenCreated>().token))).status,401);
 });
});
