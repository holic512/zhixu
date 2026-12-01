/**
 * @file operation-contracts.ts
 * @project ocs-answer-hub
 * @module services
 * @description 持久出题任务与计划的输入和实体契约。
 * @logic HTTP 与到期计划共用任务输入契约，数据库实体不含隐式 any。
 * @dependencies zod, core
 * @index_tags operations, contracts
 * @author holic512
 */
import {z} from 'zod';
import {idSchema} from '../core.js';
export const generationConfig=z.object({provider_id:idSchema,course:z.string().trim().min(1).max(200),seed_ids:z.array(idSchema).min(1).max(20),max_rounds:z.number().int().min(1).max(50).default(5),max_questions:z.number().int().min(1).max(500).default(50),batch_size:z.number().int().min(1).max(20).default(10)});
export type GenerationConfig=z.infer<typeof generationConfig>;
export const jobSchema=generationConfig.extend({kind:z.literal('generation')});
export type JobInput=z.infer<typeof jobSchema>;
export const scheduleSchema=z.object({name:z.string().trim().min(1).max(100),kind:z.literal('generation'),enabled:z.boolean().default(false),mode:z.enum(['interval','daily']).default('interval'),interval_minutes:z.number().int().min(1).max(10080).default(5),time_of_day:z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).default('03:00'),config:generationConfig});
export type ScheduleInput=z.infer<typeof scheduleSchema>;
export type Schedule=ScheduleInput&{id:string;user_id:number|null;next_run_at:Date;last_run_at:Date|null;created_at:Date;updated_at:Date};
export type Seed={id:string;title:string;type:string;options:string[];answer:string;course:string};
export type JobStatus='queued'|'running'|'completed'|'failed'|'cancelled';
export type Job={id:string;kind:'generation';user_id:number;provider_id:string|null;course:string;status:JobStatus;max_rounds:number;max_questions:number;batch_size:number;round:number;accepted:number;attempts:number;max_attempts:number;cancel_requested:boolean;lease_until:Date|null;lease_token:string|null;processed:number;error:string|null;seed_snapshot:Seed[];schedule_id:string|null;created_at:Date;updated_at:Date;merged?:boolean};
export type JobFilters={page:number;pageSize:number;status?:JobStatus};
