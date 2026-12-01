import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs/promises';import {createHash} from 'node:crypto';
import {createPool,migrate} from '../server/db.js';import {createTestDatabase} from './support/test-database.js';
test('legacy upgrade preserves users, credentials, questions, AI and history, removes retired data and grants once',{timeout:120000},async()=>{
 const database=await createTestDatabase(),p=createPool(database.url);
 try{
  await p.query(await fs.readFile('prisma/migrations/20261030000000_initial/migration.sql','utf8'));
  await p.query("INSERT INTO administrators VALUES(1,'legacy','original-hash',false,now()); INSERT INTO sessions(hash,csrf,expires_at) VALUES('old-session','old-csrf',now()+interval '1 day'); INSERT INTO providers(name,kind,priority,config_cipher) VALUES('AI','ai',1,'original-cipher'),('retired','http',2,'retired-cipher'); INSERT INTO api_tokens(name,hash,prefix,day_count) VALUES('old-token','original-token-hash','prefix',7); INSERT INTO questions(fingerprint,title,normal_title,type,answer,source,verified,conflict) VALUES('f','保留题目','保留题目','judgement','正确','old',false,true); INSERT INTO answer_versions(question_id,answer,source) SELECT id,answer,source FROM questions; INSERT INTO query_events(token_id,title,status,duration_ms) SELECT id,'保留查询','hit',10 FROM api_tokens;");
  await migrate(p);await migrate(p);
  const user=(await p.query('SELECT * FROM users')).rows[0];assert.equal(user.id,1);assert.equal(user.username,'legacy');assert.equal(user.password_hash,'original-hash');assert.equal(user.role,'admin');assert.equal(user.balance,20);assert.equal(user.frozen,0);for(const field of ['daily_limit','rpm','day_count'])assert(!(field in user));
  assert.equal((await p.query('SELECT count(*)::int n FROM credit_ledger')).rows[0].n,1);
  const token=(await p.query('SELECT * FROM api_tokens')).rows[0];assert.equal(token.hash,'original-token-hash');assert.equal(token.day_count,7);assert.equal(token.user_id,1);
  const question=(await p.query('SELECT * FROM questions')).rows[0];assert.equal(question.answer,'正确');for(const field of ['source','verified','conflict'])assert(!(field in question));
  assert.equal((await p.query('SELECT * FROM answer_versions')).rows[0].answer,'正确');
  const event=(await p.query('SELECT * FROM query_events')).rows[0];assert.equal(event.title,'保留查询');assert.equal(event.token_name,'old-token');assert.equal(event.token_prefix,'prefix');assert.equal(event.billing_status,'none');
  const ai=(await p.query('SELECT * FROM providers')).rows;assert.equal(ai.length,1);assert.equal(ai[0].config_cipher,'original-cipher');
  await assert.rejects(p.query("INSERT INTO providers(name,kind,priority,config_cipher) VALUES('blocked','http',1,'x')"),{code:'23514'});
  assert.deepEqual((await p.query("SELECT to_regclass('question_vectors') AS retired,to_regclass('question_trgm_idx')::text AS search")).rows[0],{retired:null,search:'question_trgm_idx'});
  assert.deepEqual((await p.query("SELECT extname FROM pg_extension WHERE extname IN ('vector','pg_trgm') ORDER BY extname")).rows,[{extname:'pg_trgm'}]);
  assert.equal((await p.query('SELECT count(*)::int n FROM task_schedules')).rows[0].n,0);
  const next=(await p.query("INSERT INTO users(username,password_hash) VALUES('next','hash') RETURNING id")).rows[0];assert.equal(next.id,2);
 }finally{await p.end();await database.close();}
});

test('upgrade from applied historical vector migrations preserves questions, generation and credit history',{timeout:120000},async()=>{
 const database=await createTestDatabase(process.env.TEST_LEGACY_POSTGRES_IMAGE),p=createPool(database.url);
 try{
  const migrations=[['migrations','20261030000000_initial'],['migrations','20261101000000_multiuser'],['legacy-migrations','20261101001000_semantic_jobs'],['migrations','20261109000000_query_history'],['legacy-migrations','20261109010000_workspace_refactor']];
  const hasVector=Boolean((await p.query("SELECT 1 FROM pg_available_extensions WHERE name='vector'")).rowCount);
  await p.query(`CREATE TABLE _prisma_migrations (id varchar(36) PRIMARY KEY,checksum varchar(64) NOT NULL,finished_at timestamptz,
   migration_name varchar(255) NOT NULL,logs text,rolled_back_at timestamptz,started_at timestamptz NOT NULL DEFAULT now(),applied_steps_count int NOT NULL DEFAULT 0)`);
  for(const [dir,name] of migrations){
   const sql=await fs.readFile(`prisma/${dir}/${name}/migration.sql`,'utf8');
   // 普通 PG 测试保留旧索引的表结构与数据，不引入向量扩展二进制。
   const fixture=hasVector?sql:sql.replace('CREATE EXTENSION IF NOT EXISTS vector;','').replace('vector(512)','double precision[]').replace(/^CREATE INDEX question_vector_hnsw_idx.*$/m,'');
   await p.query(fixture);
   await p.query('INSERT INTO _prisma_migrations(id,checksum,finished_at,migration_name,applied_steps_count) VALUES(gen_random_uuid()::text,$1,now(),$2,1)',[createHash('sha256').update(sql).digest('hex'),name]);
   if(name==='20261030000000_initial')await p.query("INSERT INTO administrators VALUES(1,'legacy','original-hash',false,now())");
  }
  const {id:schedule}=(await p.query("INSERT INTO task_schedules(name,kind,enabled) VALUES('生成计划','generation',true) RETURNING id")).rows[0];
  const {id:job}=(await p.query("INSERT INTO background_jobs(kind,user_id,status,schedule_id) VALUES('generation',1,'completed',$1) RETURNING id",[schedule])).rows[0];
  await p.query("INSERT INTO background_jobs(kind,user_id,status) VALUES('backfill',1,'queued')");
  const {id:question}=(await p.query("INSERT INTO questions(fingerprint,title,normal_title,type,answer,generation_task_id) VALUES('old-q','保留生成题','保留生成题','judgement','正确',$1) RETURNING id",[job])).rows[0];
  await p.query("INSERT INTO generation_previews(job_id,round,question_id,data,status) VALUES($1,1,$2,'{}','accepted')",[job,question]);
  await p.query("INSERT INTO vector_index_skips(question_id,content_hash,model,reason) VALUES($1,'old-hash','old-model','input_too_long')",[question]);
  await p.query("INSERT INTO question_vectors(question_id,embedding,content_hash,model) VALUES($1,$2,'old-hash','old-model')",[question,hasVector?'['+Array(512).fill(1).join(',')+']':[1]]);
  await migrate(p);await migrate(p);
  assert.deepEqual((await p.query("SELECT to_regclass('question_vectors') AS vectors,to_regclass('vector_index_skips') AS skips")).rows[0],{vectors:null,skips:null});
  assert.deepEqual((await p.query('SELECT id,answer,generation_task_id FROM questions')).rows,[{id:question,answer:'正确',generation_task_id:job}]);
  assert.deepEqual((await p.query('SELECT question_id,job_id FROM generation_previews')).rows,[{question_id:question,job_id:job}]);
  assert.deepEqual((await p.query('SELECT id,kind FROM background_jobs')).rows,[{id:job,kind:'generation'}]);
  assert.deepEqual((await p.query('SELECT id,kind FROM task_schedules')).rows,[{id:schedule,kind:'generation'}]);
  assert.equal((await p.query('SELECT balance FROM users')).rows[0].balance,20);
  assert.equal((await p.query('SELECT count(*)::int n FROM credit_ledger')).rows[0].n,1);
  await assert.rejects(p.query("INSERT INTO background_jobs(kind,user_id) VALUES('backfill',1)"),{code:'23514'});
 }finally{await p.end();await database.close();}
});
