import { requiredEnv } from "../_shared/env.ts"
import { createClient } from "jsr:@supabase/supabase-js@2.112.2"
import { handleCouponManagement } from "../_shared/coupon-api.ts"

const supabase = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"))

Deno.serve((req) => handleCouponManagement(req, supabase, "organizer"))
