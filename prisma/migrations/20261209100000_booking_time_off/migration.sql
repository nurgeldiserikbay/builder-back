-- Time nobody can book (days off, holidays, sick days), set in «Записи» without rebuilding the site.
CREATE TABLE "booking_blocks" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "project_id" UUID NOT NULL,
    "master_key" VARCHAR(12),
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3) NOT NULL,
    "note" VARCHAR(200),
    "created_by_user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "booking_blocks_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "booking_blocks_project_end_idx" ON "booking_blocks"("project_id", "ends_at");
ALTER TABLE "booking_blocks" ADD CONSTRAINT "booking_blocks_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Bookings the owner put in (taken by phone or in person) are told apart from the site's.
ALTER TABLE "bookings" ADD COLUMN "source" VARCHAR(10) NOT NULL DEFAULT 'site';
