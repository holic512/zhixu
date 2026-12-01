/**
 * @file question-references.ts
 * @project zhixu
 * @module AI 查题参考
 * @description 本地未命中后按分词和题干相似度召回少量题库参考。
 * @logic 课程有值时只查本课程及未分类题；过滤异常答案和图片题，结果只供 AI 判断。
 * @dependencies pg, pg_trgm, search
 * @index_tags search, lexical, ai-context
 * @author holic512
 */
import type pg from 'pg';
import {canonicalAnswer,isSafeQuestionText,prepare,type Prepared} from './search.js';

export type QuestionReference={title:string;course:string;type:string;options:string[];answer:string};
const segmenter=new Intl.Segmenter('zh-CN',{granularity:'word'});
const filler=new Set([
 ...'下列 以下 下面 下述 上述 关于 有关 题目 单选题 多选题 判断题 填空题 说法 描述 选项 选择 正确 错误 哪项 哪个 哪些 什么 如何 怎样 为什么 表示 说明 问题 属于 其中 可以 符合 用于 哪一项 不正确 多少 等于 是否 根据'.split(' '),
 ...'about the and are as be by for from in is it of on or that these this to with which what when where how following answer choose correct incorrect statement statements option options true false'.split(' ')
]);
const policy={titleChars:600,terms:8,candidates:20,references:3,contextChars:3600};

export function questionKeywords(title:string){
 const tokens=Array.from(segmenter.segment(title.slice(0,policy.titleChars)),part=>part.segment.toLowerCase());
 const words=new Set<string>();
 for(const token of tokens){
  if(token.length>=2&&token.length<=48&&/^[\p{L}\p{N}]+$/u.test(token)&&/\p{L}/u.test(token)&&!filler.has(token))words.add(token);
 }
 return [...words].sort((a,b)=>b.length-a.length).slice(0,policy.terms);
}

export async function findQuestionReferences(pool:pg.Pool,q:Prepared):Promise<QuestionReference[]>{
 const keywords=questionKeywords(q.title);
 if(!keywords.length)return [];
 const {rows}=await pool.query<QuestionReference>(`WITH candidates AS (
  SELECT id,title,course,type,options,answer,similarity(normal_title,$1) AS title_score,
   (SELECT count(*) FROM unnest($2::text[]) AS term WHERE normal_title ILIKE '%'||term||'%') AS term_hits
  FROM questions
  WHERE NOT deleted AND fingerprint<>$3 AND images='[]'::jsonb
   AND ($4='' OR course=$4 OR course='')
   AND (normal_title % $1 OR normal_title ILIKE ANY($5::text[]))
 )
 SELECT title,course,type,options,answer FROM candidates
 WHERE term_hits>=least(2,cardinality($2::text[])) OR (term_hits>0 AND title_score>=0.3) OR title_score>=0.6
 ORDER BY (course<>'' AND course=$4) DESC, title_score+0.2*term_hits DESC, (type=$6) DESC,id
 LIMIT $7`,[q.normalTitle.slice(0,policy.titleChars),keywords,q.key,q.course??'',keywords.map(word=>`%${word}%`),q.type,policy.candidates]);
 const references:QuestionReference[]=[];
 for(const row of rows){
  if(!isSafeQuestionText([row.title,row.course,...row.options,row.answer].join('\n')))continue;
  const answer=canonicalAnswer(row.answer,prepare(row));
  if(!answer)continue;
  const reference={...row,answer};
  if(JSON.stringify([...references,reference]).length>policy.contextChars)continue;
  references.push(reference);
  if(references.length===policy.references)break;
 }
 return references;
}
