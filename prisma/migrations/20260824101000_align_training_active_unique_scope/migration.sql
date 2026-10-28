-- The book is the ownership boundary for V3 pools/runs: one active record per book.
-- Replace the initial user+book indexes with the required book-wide fencing gate.
DROP INDEX "book_training_pools_user_id_book_id_active_key";
DROP INDEX "training_runs_user_id_book_id_active_key";

CREATE UNIQUE INDEX "book_training_pools_book_id_active_key"
ON "book_training_pools"("book_id")
WHERE "status" IN ('queued', 'generating', 'partial', 'ready');

CREATE UNIQUE INDEX "training_runs_book_id_active_key"
ON "training_runs"("book_id")
WHERE "status" = 'active';
