/**
 * Current-user routes.
 *
 *   GET  /api/me/subscription — the app's own Narsil Pro state, for rendering
 *     the paywall and the "Pro" badge.
 *   POST /api/me/delete — permanently delete the account (services/
 *     accountDeletion.ts). POST rather than DELETE: CORS and CloudFront are
 *     configured for GET/POST only.
 *
 * This answer is for DISPLAY ONLY. Every paid perk re-checks entitlement
 * server-side (`services/subscriptions.ts` → `isSubscriber`), because a client
 * that has been told "you are Pro" is not evidence that it is.
 */
import { Router } from "express";
import { authedUser, requireUserFor } from "../middleware/auth.js";
import { getSubscription } from "../services/subscriptions.js";
import { deleteAccount } from "../services/accountDeletion.js";
import { supabaseAdmin } from "../services/supabaseAdmin.js";
import { notifyAdmins } from "../services/push.js";

/** Reports already announced to admins (one push per report, per process). */
const announcedReports = new Set<string>();

export function meRoutes(): Router {
  const router = Router();
  router.use(requireUserFor("Sign in to manage your account."));

  router.get("/subscription", async (req, res, next) => {
    try {
      res.json(await getSubscription(authedUser(req).id));
    } catch (err) {
      next(err);
    }
  });

  /**
   * The app calls this right after it files a report (comment, upload or
   * member), so an admin hears about it within minutes: the Terms and the
   * app promise a response within 24 hours, and the admin console alone only
   * shows a badge when someone happens to open it. Only the caller's own
   * open reports from the last few minutes count, and each report is
   * announced once.
   */
  router.post("/reported", async (req, res, next) => {
    try {
      const since = new Date(Date.now() - 5 * 60_000).toISOString();
      const { data, error } = await supabaseAdmin()
        .from("content_reports")
        .select("id, target_type, reason")
        .eq("reporter_id", authedUser(req).id)
        .eq("status", "open")
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(1);
      if (error) throw new Error(`report lookup failed: ${error.message}`);
      const report = (data ?? [])[0] as
        | { id: string; target_type: string; reason: string }
        | undefined;
      if (report && !announcedReports.has(report.id)) {
        announcedReports.add(report.id);
        void notifyAdmins({
          title: "New report to review",
          body: `A ${report.target_type} was reported (${report.reason}). Open Admin → Reports.`,
          data: { type: "admin_reports" },
        });
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  router.post("/delete", async (req, res, next) => {
    try {
      await deleteAccount(authedUser(req).id);
      res.json({ deleted: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
