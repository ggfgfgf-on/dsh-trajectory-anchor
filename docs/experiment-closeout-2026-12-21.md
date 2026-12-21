# 2026-12-21 Online A/B Closeout (L1 / L2')

Status: **closed**. No further randomized control arms are active.

## Decision

- End randomized A/B measurement for L1 pullback and L2' confirm-reanchor.
- Package defaults remain unchanged: both reminders are **opt-in (default OFF)**.
- The deployment that closed the experiment keeps both reminders enabled as always-on
  informational reminders (`pullbackControlRate: 0`, `reanchorConfirmControlRate: 0`)
  and stops the trajectory audit export (`exportTrajectoryLogs: false`). These are
  per-profile settings, not package defaults.
- Core anchoring, scoring, bootstrap suppression and `anchor_status` stay enabled.

## Evidence (clean snapshot)

- Outcome file at closeout: 38 rows.
  - 29 rows are legacy (written before the L2' outcome fields existed) and are excluded
    from new-metric scoring.
  - 9 rows use the new schema.
  - 2 L2' rows were self-inflicted hot-reload artifacts (tool availability during a
    plugin reload was recorded as `unknown-tool` in the active session) and are excluded.
- **L1 pullback**: 5 new-schema observations (2 intervened / 3 control) across 2 sessions;
  intervention 50.0% vs control 33.3% (+16.7pp, one-sided p=0.70, leave-one-session-out
  max p=1.0) -> `INSUFFICIENT` (<10 observations, <5 sessions).
- **L2' confirm-reanchor**: 2 valid new-schema observations (both intervened, 0 control)
  across 2 sessions, neither recovered -> `INSUFFICIENT`.
  - Historical retrospective replay over 30 complete mount-windows (26 intervened /
    4 control) gave 11.5% vs 50.0% recovery (-38.5pp; one-sided p=0.9907 for the
    intervention being better) - direction unfavourable, control sample too small for a
    conclusive negative verdict.
- Conclusion: insufficient evidence for L1 effectiveness; no positive evidence for L2'.

## Notes for any future experiment

- Re-enabling A/B requires setting the relevant control rate > 0 (and audit export if
  audit data is needed) in the profile.
- Require per-arm minimums before PASS/FAIL (e.g. >=10 observations and >=5 sessions per arm).
- Exclude reload/availability artifacts from analysis; keep original JSONL untouched and
  filter into a separate evidence file.
