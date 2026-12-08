-- Copies created through the legacy exam API could omit the ACT provider.
UPDATE exam_entities
SET provider_key = 'act', provider_exam_type = 'ACT',
    updated_at = UTC_TIMESTAMP(6), revision = revision + 1
WHERE exam_type = 'ACT' AND provider_key = 'ielts';

-- Repair upcoming rooms while leaving committed runtime clocks intact.
UPDATE exam_schedules s
JOIN exam_entities e ON e.id = s.exam_id
LEFT JOIN exam_session_runtimes r ON r.schedule_id = s.id
SET s.provider_key = 'act', s.ielts_timing_model = NULL,
    s.updated_at = UTC_TIMESTAMP(6), s.revision = s.revision + 1
WHERE e.exam_type = 'ACT'
  AND s.status = 'scheduled'
  AND r.id IS NULL
  AND (s.provider_key = 'ielts' OR s.ielts_timing_model IS NOT NULL);
