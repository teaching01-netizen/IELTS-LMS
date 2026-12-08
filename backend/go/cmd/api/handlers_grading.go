package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"

	"example.com/ielts-proctoring/internal/act"
	"example.com/ielts-proctoring/internal/auth"
	"example.com/ielts-proctoring/internal/grading"
	"example.com/ielts-proctoring/internal/platform/answerblobs"
	"example.com/ielts-proctoring/internal/platform/apperrors"
	"example.com/ielts-proctoring/internal/platform/httpx"
	"example.com/ielts-proctoring/internal/platform/telemetry"
	resultsdomain "example.com/ielts-proctoring/internal/results"
)

// Grading policy: reads, SaveDraft, OverrideObjectiveQuestion and
// GradeObjective serve Admin|Grader; MarkComplete, MarkReadyToRelease,
// ReleaseNow and ReopenReview are Admin-only. Results reads serve
// Admin|AdminObserver|Grader|Proctor; fetching one result additionally allows Student.

// latestGradingResult loads the newest student_results row for a submission
// (WS-05: thin shim over grading.Service.LatestGradingResult; the 22-column
// scan lives in internal/grading/result_read.go). Corrupt JSON columns
// surface as *grading.ResultProjectionCorruptError — callers map it via
// writeGradingResultError to the 502 corrupt-projection envelope.
func latestGradingResult(r *http.Request, app *App, submissionID string) (map[string]any, error) {
	if app.Grading == nil {
		return nil, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured.")
	}
	return app.Grading.LatestGradingResult(r.Context(), submissionID)
}

// writeGradingResultError maps result-read failures: corrupt projections
// render the 502 corrupt-projection envelope plus a structured server-side
// log (column + submission + request IDs; raw payloads never logged), every
// other error keeps the stable envelope via httpx.WriteError.
func writeGradingResultError(w http.ResponseWriter, r *http.Request, submissionID string, err error) {
	var corrupt *grading.ResultProjectionCorruptError
	if errors.As(err, &corrupt) {
		telemetry.IncCounter(telemetry.MGradingProjectionCorrupt, "column", corrupt.Column)
		log.Printf(`{"level":"error","msg":"grading projection corrupt","column":%q,"submissionId":%q,"requestId":%q}`,
			corrupt.Column, submissionID, httpx.RequestIDOf(w, r))
		httpx.WriteError(w, r, &apperrors.Error{
			Code:       apperrors.Code("CORRUPT_PROJECTION"),
			Message:    "Grading result projection is corrupt.",
			Details:    map[string]any{"column": corrupt.Column, "submissionId": submissionID},
			HTTPStatus: http.StatusBadGateway,
		})
		return
	}
	httpx.WriteError(w, r, err)
}

// gradingLimitParam parses ?limit= with default 100 capped at 500.
func gradingLimitParam(r *http.Request) int {
	s := strings.TrimSpace(r.URL.Query().Get("limit"))
	if s == "" {
		return 100
	}
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return 100
		}
		n = n*10 + int(c-'0')
		if n > 500 {
			return 500
		}
	}
	if n <= 0 {
		return 100
	}
	return n
}

// gradingOK renders the shared 200 ok:true envelope.
func gradingOK(w http.ResponseWriter) {
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// requireGradingDB rejects requests when the pool is not wired.
func requireGradingDB(w http.ResponseWriter, r *http.Request, app *App) bool {
	if app.DB == nil {
		httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Database not configured."))
		return false
	}
	return true
}

// gradingOverridesHandler lists schedule-scoped answer-key overrides.
func gradingOverridesHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		rows, err := app.Grading.ListScheduleObjectiveOverrides(r.Context(), chi.URLParam(r, "scheduleID"))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, rows)
	}
}

// gradingSourceHandler returns the schedule's active objective-grading
// source version (draft version id, null when the schedule grades from
// its published version). Same gates as the overrides handler:
// Admin|Grader with schedule-scoped reads.
func gradingSourceHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		scheduleID := chi.URLParam(r, "scheduleID")
		versionID, err := app.Grading.GradingSourceVersionID(r.Context(), scheduleID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"draftVersionId": versionID})
	}
}

// gradingIntegrityHandler returns the schedule-level objective-grading
// integrity projection (verified counts, roll-up status, issue summaries).
// Same gates as the overrides handler: Admin|Grader schedule-scoped reads.
func gradingIntegrityHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		scheduleID := chi.URLParam(r, "scheduleID")
		overview, err := app.Grading.ObjectiveIntegrityOverview(r.Context(), scheduleID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if overview.Issues == nil {
			overview.Issues = []grading.ObjectiveIntegrityIssue{}
		}
		httpx.WriteJSON(w, http.StatusOK, overview)
	}
}

// gradingOverridePutHandler stores a schedule answer-key override for one
// question and regrades the schedule's unreleased objective sections.
func gradingOverridePutHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req grading.ObjectiveOverrideRequest
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		row, report, err := app.Grading.UpsertScheduleObjectiveOverride(r.Context(),
			chi.URLParam(r, "scheduleID"), questionIDParam(r), req,
			sess.UserID, gradingActorName(r, app, sess.UserID))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"overrideRow": row, "regradeReport": report})
	}
}

// questionIDParam decodes the {questionID} path segment. Slot question ids
// contain ":" ("blk-…:lbl-…"), which the client sends as %3A; chi routes on the
// escaped path, so the raw param would key overrides under "%3A" and never
// match the graded question.
func questionIDParam(r *http.Request) string {
	raw := chi.URLParam(r, "questionID")
	if decoded, err := url.PathUnescape(raw); err == nil {
		return decoded
	}
	return raw
}

// gradingOverrideDeleteHandler removes one schedule answer-key override and
// regrades the schedule back to the sealed key.
func gradingOverrideDeleteHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			Reason string `json:"reason"`
		}
		if err := httpx.DecodeLimitedOptional(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		report, err := app.Grading.DeleteScheduleObjectiveOverride(r.Context(),
			chi.URLParam(r, "scheduleID"), questionIDParam(r), req.Reason,
			sess.UserID, gradingActorName(r, app, sess.UserID))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"deleted": true, "regradeReport": report})
	}
}

// gradingActorName is the audit display name for a staff actor, falling back
// to the id when the profile has no name.
func gradingActorName(r *http.Request, app *App, actorID string) string {
	if name := authoringDisplayNameFor(r.Context(), app, actorID); name != "" {
		return name
	}
	return actorID
}

// gradingRegradeHandler regrades a schedule's objective sections against the
// exam's latest draft.
// Graders are fenced to their assigned schedules before the regrade runs.
func gradingRegradeHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		if sess.Role == auth.RoleGrader {
			if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, chi.URLParam(r, "scheduleID")); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		var req struct {
			Reason string `json:"reason"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draftVersionID, report, err := app.Grading.RegradeScheduleObjectivesFromLatestDraft(r.Context(),
			chi.URLParam(r, "scheduleID"), req.Reason, sess.UserID, gradingActorName(r, app, sess.UserID))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"draftVersionId": draftVersionID, "regradeReport": report})
	}
}

// gradingSubmissionHandler returns one student submission row.
func gradingSubmissionHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		submission, err := app.Grading.GetSubmission(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if sess.Role == auth.RoleGrader {
			allowed, err := gradingAssignedScheduleIDs(r.Context(), app.DB, sess.UserID)
			if err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			found := false
			for _, sid := range allowed {
				if sid == submission.ScheduleID {
					found = true
					break
				}
			}
			if !found {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"submission": submission,
		})
	}
}

// gradingSectionsHandler lists section submissions for one submission.
func gradingSectionsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if sess.Role == auth.RoleGrader {
			var scheduleID string
			if err := app.DB.QueryRowContext(r.Context(),
				`SELECT schedule_id FROM student_submissions WHERE id = ?`, submissionID).Scan(&scheduleID); err == sql.ErrNoRows {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			} else if err != nil {
				httpx.WriteError(w, r, err)
				return
			} else if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, scheduleID); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		rows, err := app.DB.QueryContext(r.Context(),
			`SELECT id, section, answers, grading_status, auto_grading_results FROM section_submissions WHERE submission_id = ?`,
			submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		defer rows.Close()
		out := []map[string]any{}
		for rows.Next() {
			var id, section, status string
			var answers, auto sql.NullString
			if err := rows.Scan(&id, &section, &answers, &status, &auto); err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			var answersVal any
			if answers.Valid && strings.TrimSpace(answers.String) != "" {
				var v any
				if json.Unmarshal([]byte(answers.String), &v) == nil {
					answersVal = v
				} else {
					answersVal = answers.String
				}
			}
			var autoVal any
			if auto.Valid && strings.TrimSpace(auto.String) != "" {
				var v any
				if json.Unmarshal([]byte(auto.String), &v) == nil {
					autoVal = v
				} else {
					autoVal = auto.String
				}
			}
			out = append(out, map[string]any{
				"id": id, "section": section, "gradingStatus": status,
				"submissionId":       submissionID,
				"answers":            answersVal,
				"autoGradingResults": autoVal,
			})
		}
		if err := rows.Err(); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if err := rows.Close(); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if err := recoverSealedObjectiveAnswersForReview(r.Context(), app.DB, submissionID, out); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// reviewSectionKeyForCell resolves the IELTS section a saved V2 response row
// belongs to. Normalized (SAT/ACT/authoring-era) modules answer through the
// assessment_modules -> assessment_sections join. Snapshot-backed IELTS exams
// store the module KEY itself as module_id ('reading', 'listening'), so the
// join yields nothing and the row's own module key is the only section
// identity available. Without this fallback every saved cell of a legacy exam
// is discarded and the review shows an empty answer map while the rows hold
// the student's answers — which is exactly how a durability fault gets
// mistaken for a lost save.
func reviewSectionKeyForCell(rawSectionKey, moduleID string) string {
	if key := normalizeReviewSectionKey(rawSectionKey); key != "" {
		return key
	}
	return normalizeReviewSectionKey(moduleID)
}

// normalizeReviewSectionKey maps a stored section or module identifier onto the
// objective section vocabulary of this read path. Exact section keys win;
// prefixed module keys ('reading-part-1', 'listening_1') keep their section.
// Anything else (an opaque module UUID whose assessment row is gone) is
// unresolvable and must not be guessed into a section.
func normalizeReviewSectionKey(raw string) string {
	key := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(raw), "_", "-"))
	if key == "" {
		return ""
	}
	for _, section := range []string{"listening", "reading"} {
		if key == section || strings.HasPrefix(key, section+"-") {
			return section
		}
	}
	return ""
}

// Row-first V2 responses are authoritative even when an older terminal
// projection sealed an empty compatibility answer map. Overlay those saved
// cells at the grading read boundary so existing submissions remain reviewable.
func recoverSealedObjectiveAnswersForReview(ctx context.Context, db *sql.DB, submissionID string, sections []map[string]any) error {
	var attemptID string
	var protocolVersion int
	if err := db.QueryRowContext(ctx, `
		SELECT COALESCE(s.attempt_id, ''), COALESCE(a.protocol_version, 1)
		FROM student_submissions s
		LEFT JOIN student_attempts a ON a.id = s.attempt_id AND a.terminal_generation = s.terminal_generation AND a.submitted_at IS NOT NULL
		WHERE s.id = ? AND s.provider_key = 'ielts'`, submissionID).Scan(&attemptID, &protocolVersion); err == sql.ErrNoRows {
		return nil
	} else if err != nil {
		return err
	}
	if attemptID == "" || protocolVersion < 2 {
		return nil
	}

	rows, err := db.QueryContext(ctx, `
		SELECT COALESCE(s.section_key, ''), r.module_id, r.question_id, CAST(r.response AS CHAR)
		FROM attempt_responses_v2 r
		LEFT JOIN assessment_modules m ON m.id = r.module_id
		LEFT JOIN assessment_sections s ON s.id = m.section_id
		WHERE r.attempt_id = ?`, attemptID)
	if err != nil {
		return err
	}
	defer rows.Close()
	cellsBySection := map[string][]answerblobs.Cell{}
	for rows.Next() {
		var sectionKey, moduleID, questionID, canonical string
		if err := rows.Scan(&sectionKey, &moduleID, &questionID, &canonical); err != nil {
			return err
		}
		if key := reviewSectionKeyForCell(sectionKey, moduleID); key != "" {
			cellsBySection[key] = append(cellsBySection[key], answerblobs.Cell{
				QuestionID: questionID, ModuleID: moduleID, SectionKey: key,
				Canonical: json.RawMessage(canonical),
			})
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	for sectionKey, cells := range cellsBySection {
		blobs, err := answerblobs.Assemble(cells)
		if err != nil {
			return err
		}
		var saved map[string]any
		if err := json.Unmarshal([]byte(blobs.Answers), &saved); err != nil {
			return err
		}
		for _, section := range sections {
			if section["section"] != sectionKey || len(saved) == 0 {
				continue
			}
			payload, _ := section["answers"].(map[string]any)
			if payload == nil {
				payload = map[string]any{}
			}
			answers, _ := payload["answers"].(map[string]any)
			if answers == nil {
				answers = map[string]any{}
			}
			for questionID, answer := range saved {
				answers[questionID] = answer
			}
			payload["type"] = sectionKey
			payload["answers"] = answers
			section["answers"] = payload
			break
		}
	}
	return nil
}

// gradingOverrideQuestionHandler records a per-question teacher override.
func gradingOverrideQuestionHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			Points      float64 `json:"points"`
			TeacherName string  `json:"teacherName"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		section := chi.URLParam(r, "section")
		questionID := questionIDParam(r)
		if err := app.Grading.OverrideObjectiveQuestion(r.Context(), submissionID, section, questionID, req.Points, sess.UserID, req.TeacherName); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		gradingOK(w)
	}
}

// gradingWritingTasksHandler lists writing task submissions for review.
// Graders are fenced to their assigned schedules like the other
// submission-scoped reads.
func gradingWritingTasksHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if sess.Role == auth.RoleGrader {
			var scheduleID string
			if err := app.DB.QueryRowContext(r.Context(),
				`SELECT schedule_id FROM student_submissions WHERE id = ?`, submissionID).Scan(&scheduleID); err == sql.ErrNoRows {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			} else if err != nil {
				httpx.WriteError(w, r, err)
				return
			} else if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, scheduleID); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		rows, err := app.DB.QueryContext(r.Context(),
			`SELECT w.id, w.submission_id, w.task_id, w.task_label, w.prompt, w.student_text,
				w.word_count, w.grading_status, w.submitted_at, COALESCE(a.protocol_version, 1)
			FROM writing_task_submissions w
			LEFT JOIN student_submissions s ON s.id = w.submission_id
			LEFT JOIN student_attempts a ON a.id = s.attempt_id
			WHERE w.submission_id = ?
			ORDER BY w.task_id ASC`,
			submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		defer rows.Close()
		out := []map[string]any{}
		for rows.Next() {
			var id, rowSubmissionID, taskID, label, prompt, studentText, status string
			var words sql.NullInt64
			var submittedAt time.Time
			var protocolVersion int
			if err := rows.Scan(&id, &rowSubmissionID, &taskID, &label, &prompt, &studentText, &words, &status, &submittedAt, &protocolVersion); err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			row := map[string]any{
				"id": id, "submissionId": rowSubmissionID,
				"taskId": taskID, "taskLabel": label,
				"prompt": prompt, "studentText": studentText,
				"gradingStatus": status, "submittedAt": submittedAt,
			}
			if protocolVersion >= 2 {
				row["responseFormat"] = "plain_text"
			} else {
				row["responseFormat"] = "html"
			}
			if words.Valid {
				row["wordCount"] = words.Int64
			}
			out = append(out, row)
		}
		if err := rows.Err(); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if err := rows.Close(); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if err := recoverSealedWritingForReview(r.Context(), app.DB, submissionID, out); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// gradingStartReviewHandler opens a review draft checkpoint. Graders are
// fenced to their assigned schedules before the draft write.
func gradingStartReviewHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if sess.Role == auth.RoleGrader {
			var scheduleID string
			if err := app.DB.QueryRowContext(r.Context(),
				`SELECT schedule_id FROM student_submissions WHERE id = ?`, submissionID).Scan(&scheduleID); err == sql.ErrNoRows {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			} else if err != nil {
				httpx.WriteError(w, r, err)
				return
			} else if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, scheduleID); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		if err := app.Grading.SaveDraft(r.Context(), submissionID, sess.UserID, map[string]any{}); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingReviewDraftGetHandler returns the saved review draft checkpoint.
func gradingReviewDraftGetHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingReviewDraftPutHandler merges and saves the review draft checkpoint.
func gradingReviewDraftPutHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			Draft         map[string]any `json:"draft"`
			SectionDrafts any            `json:"sectionDrafts"`
			Revision      *int           `json:"revision"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		merged := map[string]any{}
		for k, v := range req.Draft {
			merged[k] = v
		}
		if req.SectionDrafts != nil {
			merged["sectionDrafts"] = req.SectionDrafts
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.SaveDraftWithRevision(r.Context(), submissionID, sess.UserID, merged, req.Revision); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingMarkCompleteHandler finalizes grading (admin-only).
func gradingMarkCompleteHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin)
		if sess == nil {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.MarkComplete(r.Context(), submissionID, sess.UserID); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingMarkReadyHandler gates a submission for release (admin-only).
func gradingMarkReadyHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin)
		if sess == nil {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.MarkReadyToRelease(r.Context(), submissionID, sess.UserID); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingReleaseNowHandler releases a ready submission (admin-only).
func gradingReleaseNowHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin)
		if sess == nil {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.ReleaseNow(r.Context(), submissionID, sess.UserID); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		result, err := latestGradingResult(r, app, submissionID)
		if err != nil {
			writeGradingResultError(w, r, submissionID, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, result)
	}
}

// gradingScheduleReleaseHandler pins a future release timestamp for a ready
// submission (admin-only). It mirrors ScheduleReleaseRequest.release_at
// (camelCase releaseAt, RFC3339) and renders 422 on a missing or
// unparseable timestamp, matching the task contract; DecodeLimited failures
// keep their 400 envelope via httpx.WriteError.
func gradingScheduleReleaseHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin)
		if sess == nil {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			ReleaseAt string `json:"releaseAt"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		releaseAt, err := time.Parse(time.RFC3339, strings.TrimSpace(req.ReleaseAt))
		if err != nil {
			httpx.WriteError(w, r, &apperrors.Error{Code: apperrors.CodeBadRequest, Message: "releaseAt must be an RFC3339 timestamp.", HTTPStatus: 422})
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.ScheduleRelease(r.Context(), submissionID, sess.UserID, releaseAt); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingReopenHandler reopens a finalized submission (admin-only).
func gradingReopenHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin)
		if sess == nil {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			Reason string `json:"reason"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		submissionID := chi.URLParam(r, "submissionID")
		if err := app.Grading.ReopenReview(r.Context(), submissionID, sess.UserID, req.Reason); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		draft, err := app.Grading.GetReviewDraft(r.Context(), submissionID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, draft)
	}
}

// gradingResultEventsHandler serves the best-effort audit trail for a result.
func gradingResultEventsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		resultID := chi.URLParam(r, "resultID")
		rows, err := app.DB.QueryContext(r.Context(),
			`SELECT id, action, created_at FROM review_events WHERE submission_id = (SELECT submission_id FROM student_results WHERE id = ?) ORDER BY created_at DESC LIMIT 200`,
			resultID)
		if err != nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		defer rows.Close()
		out := []map[string]any{}
		for rows.Next() {
			var id, action string
			var created string
			if err := rows.Scan(&id, &action, &created); err != nil {
				httpx.WriteJSON(w, http.StatusOK, []any{})
				return
			}
			out = append(out, map[string]any{
				"id": id, "action": action, "createdAt": created,
			})
		}
		if err := rows.Err(); err != nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsListHandler lists ready-to-release results, optional ?provider=.
func resultsListHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		provider := strings.TrimSpace(r.URL.Query().Get("provider"))
		out, err := app.Results.ListReadyToRelease(r.Context(), actorOf(r.Context()), provider, gradingLimitParam(r))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsDashboardHandler serves the provider-neutral admin results read
// model. It includes released, ready, reopened, pending, and invalidated
// outcomes so the UI never has to invent rows for a provider.
func resultsDashboardHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		provider := strings.TrimSpace(r.URL.Query().Get("provider"))
		out, err := app.Results.ListDashboard(r.Context(), actorOf(r.Context()), provider, gradingLimitParam(r))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsAnalyticsHandler serves aggregate release counters over the latest
// student_results versions (mirrors ResultsService::analytics; roles
// Admin|AdminObserver|Grader|Proctor; tenant actors scope to their org +
// assignment, platform readers see all, no-scope actors see zero rows).
func resultsAnalyticsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		out, err := app.Results.Analytics(r.Context(), actorOf(r.Context()))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func enforceExportRateLimit(app *App, w http.ResponseWriter, r *http.Request) bool {
	actor := actorOf(r.Context())
	if strings.TrimSpace(actor.UserID) == "" {
		return true
	}
	key := "export:" + actor.UserID
	if app.Limiter != nil {
		local := app.Limiter.Allow(httpx.RateLimitConfig{
			MaxRequests: app.Config.RateLimitExportPerUser,
			Window:      time.Duration(app.Config.RateLimitExportPerUserWindowSecs) * time.Second,
			Tier:        "results-export",
		}, key)
		if !local.Allowed {
			httpx.WriteRateLimitExceeded(w, r, "results-export", "user", local.RetryAfter)
			return false
		}
	}
	if app.ExportLimiter != nil && !app.Config.RateLimitLocalOnly() {
		allowed, retryAfter, err := app.ExportLimiter.Check(r.Context(), actor.UserID)
		if err != nil {
			telemetry.IncCounter(
				telemetry.MRatelimitDBErrorTotal,
				"tier", "results-export",
				"key_class", "user",
			)
		} else if !allowed {
			httpx.WriteRateLimitExceeded(w, r, "results-export", "user", retryAfter)
			return false
		}
	}
	return true
}

// resultsExportHandler restores the Rust-compatible legacy export contract.
func resultsExportHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !enforceExportRateLimit(app, w, r) {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		items, err := app.Results.ExportVisible(r.Context(), actorOf(r.Context()))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if items == nil {
			items = []resultsdomain.DashboardResult{}
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"format": "json", "generatedAt": time.Now().UTC(),
			"count": len(items), "items": items,
		})
	}
}

// gradingProfileExportHandler is the additive selected-submission export
// contract used by current Go clients. It does not overload /results/export.
func gradingProfileExportHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader) == nil {
			return
		}
		if !enforceExportRateLimit(app, w, r) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		var req struct {
			SubmissionIDs []string `json:"submissionIds"`
			ProfileID     string   `json:"profileId"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		out, err := app.Grading.Export(r.Context(), actorOf(r.Context()), req.SubmissionIDs, req.ProfileID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsSATListHandler is retained as a compatibility list for older clients.
func resultsSATListHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		out, err := app.Results.ListSATResults(r.Context(), actorOf(r.Context()))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func resultsSATAccessGroupsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		out, err := app.Results.ListSATAccessGroups(r.Context(), actorOf(r.Context()))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			out = []resultsdomain.SATAccessGroup{}
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func resultsSATAttemptsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		examID := strings.TrimSpace(r.URL.Query().Get("examId"))
		scheduleID := strings.TrimSpace(r.URL.Query().Get("scheduleId"))
		if examID == "" || scheduleID == "" {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "examId and scheduleId are required."))
			return
		}
		limit, offset := 50, 0
		var err error
		if value := r.URL.Query().Get("limit"); value != "" {
			limit, err = strconv.Atoi(value)
			if err != nil || limit < 1 || limit > 100 {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "limit must be between 1 and 100."))
				return
			}
		}
		if value := r.URL.Query().Get("offset"); value != "" {
			offset, err = strconv.Atoi(value)
			if err != nil || offset < 0 {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "offset must be a non-negative integer."))
				return
			}
		}
		needle := strings.TrimSpace(r.URL.Query().Get("q"))
		scoreFilter := strings.TrimSpace(r.URL.Query().Get("scoreFilter"))
		if scoreFilter != "" && scoreFilter != "all" && scoreFilter != "available" && scoreFilter != "unavailable" {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "scoreFilter must be all, available, or unavailable."))
			return
		}
		opts := resultsdomain.SATAttemptOptions{Status: strings.TrimSpace(r.URL.Query().Get("status"))}
		switch opts.Status {
		case "", "all", "completed", "running", "ended", "other":
		default:
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "status must be all, completed, running, ended, or other."))
			return
		}
		for name, dst := range map[string]**time.Time{"from": &opts.From, "to": &opts.To} {
			value := strings.TrimSpace(r.URL.Query().Get(name))
			if value == "" {
				continue
			}
			parsed, perr := time.Parse(time.RFC3339, value)
			if perr != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, name+" must be an RFC 3339 timestamp."))
				return
			}
			utc := parsed.UTC()
			*dst = &utc
		}
		out, err := app.Results.ListSATAttempts(r.Context(), actorOf(r.Context()), examID, scheduleID, limit, offset, needle, scoreFilter, opts)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsACTScienceHandler lists sealed ACT science reports, optional ?scheduleId=.
// Errors keep the stable envelope via httpx.WriteError: unknown (non-apperrors)
// failures render 500 INTERNAL without leaking internals, and DB outages
// surface through the service as retryable errors (Phase 02 AT02-11).
func resultsACTScienceHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.ACT == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "ACT service not configured."))
			return
		}
		scheduleID := strings.TrimSpace(r.URL.Query().Get("scheduleId"))
		out, err := app.ACT.ListScienceReports(r.Context(), actorOf(r.Context()), act.ReportFilter{ScheduleID: scheduleID, Limit: gradingLimitParam(r)})
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if out == nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsACTScienceDetailHandler returns one sealed ACT science attempt
// with per-question rows. Same role gate as the ACT list
// (Admin|Grader|Proctor); pending/unsealed attempts surface NOT_FOUND so
// the UI renders its pending empty state instead of a fabricated table.
func resultsACTScienceDetailHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.ACT == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "ACT service not configured."))
			return
		}
		attemptID := strings.TrimSpace(chi.URLParam(r, "attemptID"))
		out, err := app.ACT.GetScienceDetail(r.Context(), actorOf(r.Context()), attemptID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsSATRawdataExportHandler serves GET /results/sat/export/rawdata with
// {schemaVersion, headerRows, rows} for one (examId, scheduleId) Student
// Access group. It reuses the SAT result read roles plus the shared export
// rate limiter, and exports from student_attempts rather than assessment_results
// so pending/unscored/active attempts are included.
//
// The xlsx workbook always carries SAT Math and SAT Verbal. Admins,
// admin_observers and proctors additionally receive a SAT Forms sheet with the
// candidate's form answers and per-form status when the room configures forms;
// graders never do (no answer access), so the sheet count varies by role under
// the same filename.
func resultsSATRawdataExportHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if !enforceExportRateLimit(app, w, r) {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		examID := strings.TrimSpace(r.URL.Query().Get("examId"))
		scheduleID := strings.TrimSpace(r.URL.Query().Get("scheduleId"))
		if examID == "" || scheduleID == "" {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "examId and scheduleId are required."))
			return
		}
		format := strings.TrimSpace(r.URL.Query().Get("format"))
		if format != "" && format != "xlsx" {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeValidation, "format must be xlsx when provided."))
			return
		}
		out, err := app.Results.ExportSATRawdata(r.Context(), actorOf(r.Context()), examID, scheduleID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if format == "xlsx" {
			workbook, err := resultsdomain.BuildSATRawdataXLSX(out)
			if err != nil {
				log.Printf("sat rawdata workbook generation failed: %v", err)
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeInternal, "SAT RAWDATA workbook could not be generated."))
				return
			}
			w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
			w.Header().Set("Content-Disposition", `attachment; filename="sat-rawdata.xlsx"`)
			w.Header().Set("Cache-Control", "private, no-store")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(workbook)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func resultsSATAttemptAnswersHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		out, err := app.Results.GetSATAttemptAnswers(r.Context(), actorOf(r.Context()), chi.URLParam(r, "attemptID"))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsSATGetHandler returns one SAT result with section detail.
func resultsSATGetHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleAdminObserver, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		resultID := chi.URLParam(r, "resultID")
		out, err := app.Results.GetSATResult(r.Context(), actorOf(r.Context()), resultID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsEventsHandler serves the best-effort release audit trail.
func resultsEventsHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if requireRole(w, r, auth.RoleAdmin, auth.RoleGrader, auth.RoleProctor) == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		resultID := chi.URLParam(r, "resultID")
		rows, err := app.DB.QueryContext(r.Context(),
			`SELECT id, created_at FROM release_events WHERE result_id = ? ORDER BY created_at DESC LIMIT 200`,
			resultID)
		if err != nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		defer rows.Close()
		out := []map[string]any{}
		for rows.Next() {
			var id, created string
			if err := rows.Scan(&id, &created); err != nil {
				httpx.WriteJSON(w, http.StatusOK, []any{})
				return
			}
			out = append(out, map[string]any{"id": id, "createdAt": created})
		}
		if err := rows.Err(); err != nil {
			httpx.WriteJSON(w, http.StatusOK, []any{})
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// resultsGetHandler re-materializes one released result from its snapshot.
// Students are allowed alongside Admin|Grader|Proctor.
func resultsGetHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireSession(w, r)
		if sess == nil {
			return
		}
		switch sess.Role {
		case auth.RoleAdmin, auth.RoleGrader, auth.RoleProctor, auth.RoleStudent:
		default:
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeForbidden, "Forbidden."))
			return
		}
		if app.Results == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Results service not configured."))
			return
		}
		resultID := chi.URLParam(r, "resultID")
		out, err := app.Results.RematerializeFromSnapshot(r.Context(), actorOf(r.Context()), resultID)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

// gradingRegradePreviewHandler plans a regrade without writing anything.
// Graders are fenced to their assigned schedules before the preview runs.
func gradingRegradePreviewHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		scheduleID := chi.URLParam(r, "scheduleID")
		if sess.Role == auth.RoleGrader {
			if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, scheduleID); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		preview, err := app.Grading.PreviewScheduleObjectiveRegrade(r.Context(), scheduleID, r.URL.Query().Get("scope"))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, preview)
	}
}

// gradingRegradeReleasedHandler applies a released-only preview through the
// audited action. Normal regrade still skips released results.
func gradingRegradeReleasedHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		sess := requireRole(w, r, auth.RoleAdmin, auth.RoleGrader)
		if sess == nil {
			return
		}
		if !requireGradingDB(w, r, app) {
			return
		}
		if app.Grading == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Grading service not configured."))
			return
		}
		scheduleID := chi.URLParam(r, "scheduleID")
		if sess.Role == auth.RoleGrader {
			if err := requireGraderSchedule(r.Context(), app.DB, sess.UserID, scheduleID); err != nil {
				httpx.WriteError(w, r, apperrors.New(apperrors.CodeNotFound, "Resource not found."))
				return
			}
		}
		var req struct {
			Reason       string `json:"reason"`
			PreviewToken string `json:"previewToken"`
		}
		if err := httpx.DecodeLimited(r, httpx.MaxAdminBodyBytes, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		preview, report, err := app.Grading.RegradeReleasedScheduleObjectives(r.Context(),
			scheduleID, req.PreviewToken, req.Reason, sess.UserID, gradingActorName(r, app, sess.UserID))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"preview": preview, "regradeReport": report,
		})
	}
}
