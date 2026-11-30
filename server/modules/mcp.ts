/**
 * @file mcp.ts
 * @project zhixu
 * @module MCP 查题
 * @description 在 Fastify 提供无状态 Streamable HTTP 查题工具。
 * @logic 先校验来源和凭证，再交由 SDK 兼容两代协议；仅实际查题进入查询结算。
 * @dependencies MCP TypeScript SDK, fastify, TokensRepository, accounts, Engine
 * @index_tags mcp, query, bearer, credits
 * @author holic512
 */
import {createMcpHandler,McpServer} from '@modelcontextprotocol/server';
import type {FastifyInstance} from 'fastify';
import type pg from 'pg';
import {z} from 'zod';
import {MCP_PATH} from '../../shared/contracts.js';
import {reserveQuery} from '../accounts.js';
import {fail,questionSchema} from '../core.js';
import type {Engine} from '../engine.js';
import {logError,logEvent} from '../logging.js';
import {TokensRepository} from '../repositories/tokens.js';
import {digest} from '../security.js';

const resultSchema=z.object({
 code:z.union([z.literal(0),z.literal(1)]),question:z.string(),answer:z.string().nullable(),
 source:z.string().nullable(),eventId:z.string(),message:z.string().optional()
});
type McpQueryContext={tokenHash:string;requestId:string};

export function registerMcp(app:FastifyInstance,pool:pg.Pool,engine:Engine,origin:string,version:string){
 const endpoint=new URL(MCP_PATH,origin),tokens=new TokensRepository(pool);
 const mcp=createMcpHandler(({authInfo})=>{
  const {tokenHash,requestId}=authInfo!.extra as McpQueryContext;
  const server=new McpServer({name:'zhixu',version});
  server.registerTool('query_question',{
   title:'查题',
   description:'先查知序本地题库，未命中时按现有配置调用 AI。受理计入凭证调用次数，成功获得答案扣 1 积分。',
   inputSchema:questionSchema,outputSchema:resultSchema,
   annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false}
  },async input=>{
   try{
    const reserved=await reserveQuery(pool,input,{tokenHash},requestId);
    const {code,question,answer,source,eventId,message}=await engine.query(input,reserved.tokenId,reserved.eventId,requestId);
    const result={code,question,answer,source,eventId,...(message===undefined?{}:{message})};
    return {structuredContent:result,content:[{type:'text',text:JSON.stringify(result)}]};
   }catch(error){
    const statusCode=error instanceof Error?(error as Error&{statusCode?:number}).statusCode??500:500;
    const status=[401,402,403,429].includes(statusCode)?statusCode:500;
    const message=status!==500&&error instanceof Error?error.message:'查题暂不可用，请按请求编号检查日志';
    logEvent('mcp.query.failed',{requestId,statusCode:status,error:logError(error)},status===500?'error':'warn');
    return {isError:true,content:[{type:'text',text:JSON.stringify({status,message,requestId})}]};
   }
  });
  return server;
 },{legacy:'stateless',maxSubscriptions:0,onerror:error=>logEvent('mcp.protocol.error',{error:logError(error)},'warn')});

 app.route({method:['POST','GET','DELETE'],url:MCP_PATH,async handler(req,reply){
  reply.header('Cache-Control','no-store');
  if(req.headers.host?.toLowerCase()!==endpoint.host||req.headers.origin!==undefined&&req.headers.origin!==endpoint.origin){
   throw fail('MCP 请求来源不受信任',403);
  }
  const token=/^Bearer +([^\s,]{1,200})$/i.exec(req.headers.authorization??'')?.[1];
  const tokenHash=token?digest(token):'';
  const credential=token?await tokens.queryCredential(tokenHash):undefined;
  if(!token||!credential){
   reply.header('WWW-Authenticate','Bearer realm="zhixu"');
   throw fail('查题凭证无效、已撤销或已过期',401);
  }
  if(credential.disabled||credential.deleted_at||credential.must_change)throw fail('账号不可用或需要修改密码',403);

  const headers=new Headers();
  for(const [name,value] of Object.entries(req.headers))if(value!==undefined)headers.set(name,Array.isArray(value)?value.join(', '):value);
  const abort=new AbortController();
  reply.raw.once('close',()=>abort.abort());
  const request=new Request(endpoint,{method:req.method,headers,signal:abort.signal});
  const response=await mcp.fetch(request,{parsedBody:req.body,authInfo:{token,clientId:credential.id,scopes:[],extra:{tokenHash,requestId:req.id}}});
  response.headers.append('Cache-Control','no-store');
  return reply.send(response);
 }});
 app.addHook('onClose',()=>mcp.close());
}
