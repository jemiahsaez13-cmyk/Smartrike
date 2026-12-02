-- =============================================================================
-- Migration 097: Remove TODA route restriction on booking acceptance
-- -----------------------------------------------------------------------------
-- Migration 093 added enforce_driver_toda_route_trigger which blocked a driver
-- from accepting any ride outside their TODA's registered routes. This is
-- replaced with a first-come, first-served model: all verified drivers see and
-- can accept all pending bookings regardless of route.
--
-- The trigger function and trigger are dropped. The helper functions
-- (barangay_key, place_in_barangay, driver_toda_covers_booking) are left in
-- place — they are still used by other parts of the system.
-- =============================================================================

DROP TRIGGER IF EXISTS enforce_driver_toda_route_trigger ON public.bookings;
DROP FUNCTION IF EXISTS public.enforce_driver_toda_route();
