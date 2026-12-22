
import { Router } from "express";

const router = Router();

// ---------------------------------------------------------------------------
// GET /api/auth-config — public, unauthenticated feature flags
//
// Tells the frontend which sign-in methods are actually configured so the UI
// can hide a provider that would only fail at runtime. It exposes nothing
// sensitive: just whether a value exists in the environment, never the value
// itself.
// ---------------------------------------------------------------------------
router.get("/", (_req, res) => {
  const googleEnabled = Boolean(
    process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
  );

  return res.json({
    success: true,
    providers: {
      email: true,
      google: googleEnabled,
    },
  });
});

export default router;
