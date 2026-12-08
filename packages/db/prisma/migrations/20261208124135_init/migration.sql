-- CreateEnum
CREATE TYPE "BatchState" AS ENUM ('pending', 'processing', 'completed', 'completed_with_failures');

-- CreateEnum
CREATE TYPE "RecordStatus" AS ENUM ('pending', 'in_flight', 'enriched', 'failed');

-- CreateTable
CREATE TABLE "batches" (
    "id" UUID NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "payload_hash" CHAR(64) NOT NULL,
    "total_records" INTEGER NOT NULL,
    "state" "BatchState" NOT NULL DEFAULT 'pending',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "batch_records" (
    "id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "RecordStatus" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "last_error" TEXT,
    "last_error_retriable" BOOLEAN,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "batch_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "enrichment_results" (
    "id" UUID NOT NULL,
    "batch_record_id" UUID NOT NULL,
    "data" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "enrichment_results_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "batches_idempotency_key_key" ON "batches"("idempotency_key");

-- CreateIndex
CREATE INDEX "batch_records_batch_id_status_idx" ON "batch_records"("batch_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "batch_records_batch_id_position_key" ON "batch_records"("batch_id", "position");

-- CreateIndex
CREATE UNIQUE INDEX "enrichment_results_batch_record_id_key" ON "enrichment_results"("batch_record_id");

-- AddForeignKey
ALTER TABLE "batch_records" ADD CONSTRAINT "batch_records_batch_id_fkey" FOREIGN KEY ("batch_id") REFERENCES "batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "enrichment_results" ADD CONSTRAINT "enrichment_results_batch_record_id_fkey" FOREIGN KEY ("batch_record_id") REFERENCES "batch_records"("id") ON DELETE CASCADE ON UPDATE CASCADE;
