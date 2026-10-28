-- SQLite partial unique indexes enforce one active pool and one active run per user/book.
-- Failed pools/runs remain historical and do not block retry or a later run.
CREATE UNIQUE INDEX "book_training_pools_user_id_book_id_active_key"
ON "book_training_pools"("user_id", "book_id")
WHERE "status" IN ('queued', 'generating', 'partial', 'ready');

CREATE UNIQUE INDEX "training_runs_user_id_book_id_active_key"
ON "training_runs"("user_id", "book_id")
WHERE "status" = 'active';
