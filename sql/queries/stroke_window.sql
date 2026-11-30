-- name: InsertStrokeWindow :exec
INSERT INTO stroke_window
(id, participation_id, stroke_amount,
feature_version, window_start_ms, window_end_ms,
ud_median, ud_mad,
du1_median, du1_mad,
du2_median, du2_mad,
dd_median, dd_mad,
uu_median, uu_mad)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON DUPLICATE KEY UPDATE id = VALUES(id);

-- name: SelectStrokeWindows :many
SELECT stroke_window.*
FROM stroke_window
JOIN participation ON participation.id = stroke_window.participation_id
WHERE stroke_window.participation_id = ?
  AND (
    stroke_window.feature_version = 0
    OR (
      stroke_window.window_start_ms >= (UNIX_TIMESTAMP(participation.created_at) - 120) * 1000
      AND stroke_window.window_end_ms <= (UNIX_TIMESTAMP(participation.expires_at) + 120) * 1000
    )
  )
ORDER BY stroke_window.created_at DESC;
