-- CreateIndex
CREATE UNIQUE INDEX "pool_answer_records_user_id_pool_question_id_local_date_key" ON "pool_answer_records"("user_id", "pool_question_id", "local_date");
