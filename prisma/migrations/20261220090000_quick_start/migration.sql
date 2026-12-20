-- The short path of a booking site: services, hours and contacts the owner typed on one screen, and trial bookings made there.
ALTER TABLE "projects" ADD COLUMN "quick_start" JSONB;
