BEGIN;
DROP TABLE IF EXISTS question_vectors, vector_index_skips;
DROP TRIGGER IF EXISTS questions_content_version ON questions;
DROP FUNCTION IF EXISTS bump_question_content_version();
ALTER TABLE questions DROP COLUMN IF EXISTS content_version;

DELETE FROM task_schedules WHERE kind='backfill';
DELETE FROM background_jobs WHERE kind='backfill';
ALTER TABLE task_schedules DROP CONSTRAINT task_schedules_kind_check,
 ADD CONSTRAINT task_schedules_kind_check CHECK(kind='generation');
ALTER TABLE background_jobs DROP CONSTRAINT background_jobs_kind_check,
 ADD CONSTRAINT background_jobs_kind_check CHECK(kind='generation'),
 DROP COLUMN IF EXISTS cursor_id, DROP COLUMN IF EXISTS skipped_count;

CREATE INDEX IF NOT EXISTS question_trgm_idx ON questions USING gin(normal_title gin_trgm_ops);
COMMIT;
