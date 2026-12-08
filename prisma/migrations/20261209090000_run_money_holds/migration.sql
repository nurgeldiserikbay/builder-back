-- Long AI runs (agent tasks, browser cases) set money aside for their whole run without blocking stage requests.
ALTER TABLE "ai_reservations" ADD COLUMN "blocking" BOOLEAN NOT NULL DEFAULT true;
