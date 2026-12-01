import test from 'node:test';import assert from 'node:assert/strict';
import {workspace} from './support/workspace.js';import {encrypt} from '../server/security.js';import {prepare} from '../server/search.js';import {storeQuestion} from '../server/modules/questions.js';import type {Transport} from '../server/providers.js';
test('AI fallback reuses one lexical reference snapshot and persists safe failures',{timeout:120000},async t=>{
 for(const method of ['info','warn','error']as const)t.mock.method(console,method,()=>{});
 let calls=0;let response:Transport=async()=>({choices:[{message:{content:'{"answer":"正确"}'}}]});
 const f=await workspace({transport:(...args)=>{calls++;return response(...args);}});
 try{
  const noProvider=await f.engine.query({title:'数据库事务的隔离级别',type:'judgement'},null);assert.equal(noProvider.failureCode,'no_provider');assert.deepEqual(noProvider.attempts.map(a=>a.kind),['local']);
  for(const [index,name]of ['first','second'].entries())await f.pool.query("INSERT INTO providers(name,kind,enabled,priority,timeout_ms,config_cipher) VALUES($1,'ai',true,$2,1000,$3)",[name,index+1,encrypt({baseUrl:`https://${name}.example/v1`,apiKey:'private-api-key',model:'fixture'},f.key)]);
  const reference=prepare({title:'并发执行的事务需要隔离。',type:'judgement',course:'数据库'});
  await storeQuestion(f.pool,reference,'正确');
  const local=await f.engine.query(reference,null);assert.equal(local.source,'本地题库');assert.deepEqual(local.attempts.map(a=>a.kind),['local']);assert.equal(calls,0);
  const query={title:'事务并发时设置隔离级别的目的是什么？',type:'single',course:'数据库',options:['减少磁盘占用','防止并发异常']};
  response=async(url,_m,_h,body)=>{
   const {messages}=body as {messages:{content:string}[]};
   const payload=JSON.parse(messages[1].content.split('\n待解题数据：')[1]);
   assert.deepEqual(payload.question.options,[{id:'o1',text:'减少磁盘占用'},{id:'o2',text:'防止并发异常'}]);
   assert.deepEqual(payload.references,[{title:reference.title,course:'数据库',type:'judgement',options:[],answer:'正确'}]);
   assert(messages[0].content.includes('不要复制参考题的选项编号'));
   if(url.includes('first')){await storeQuestion(f.pool,reference,'错误',true);return {choices:[{message:{content:'{"answer":null}'}}]};}
   return {choices:[{message:{content:'{"answer":"o2"}'}}]};
  };
  const success=await f.engine.query(query,null);assert.equal(success.answer,'防止并发异常');assert.equal(success.source,'second');assert.deepEqual(success.attempts.map(a=>a.kind),['local','reference','ai','ai']);assert.equal(calls,2);
  assert.equal((await f.engine.query(query,null)).source,'本地题库');assert.equal(calls,2);
  await f.pool.query("UPDATE providers SET enabled=false WHERE name='second'");
  response=async(_url,_m,_h,body)=>{
   const {messages}=body as {messages:{content:string}[]};
   assert.deepEqual(JSON.parse(messages[1].content.split('\n待解题数据：')[1]).references,[]);
   return {choices:[{message:{content:'{"answer":"正确"}'}}]};
  };
  const unassisted=await f.engine.query({title:'法国的首都是巴黎。',type:'judgement'},null);
  assert.equal(unassisted.answer,'正确');assert.equal(unassisted.attempts.find(a=>a.kind==='reference')?.status,'miss');
  const scenarios=[['output_limit',{choices:[{finish_reason:'length',message:{content:'{"answer":"正确"}',reasoning_content:'private-reasoning'}}]}],['reasoning_only',{choices:[{message:{content:'',reasoning_content:'private-reasoning'}}]}],['model_refusal',{choices:[{message:{content:null,refusal:'private-api-key'}}]}],['response_mapping',{choices:[{message:{content:'bad JSON private-api-key'}}]}],['answer_mismatch',{choices:[{message:{content:'{"answer":"unknown"}'}}]}]]as const;
  for(const [code,payload]of scenarios){response=async()=>payload;const result=await f.engine.query({title:'失败 '+code,type:'judgement'},null);assert.equal(result.code,0);assert.equal(result.failureCode,code);const event=(await f.pool.query('SELECT status,failure_code,attempts FROM query_events WHERE id=$1',[result.eventId])).rows[0];assert.equal(event.failure_code,code);assert.equal(event.status,'miss');assert(!JSON.stringify(event).includes('private-api-key'));assert(!JSON.stringify(event).includes('private-reasoning'));}
 }finally{await f.close();}
});
