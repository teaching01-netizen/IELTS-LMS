package main

import (
	"net/http"
	"time"

	"example.com/ielts-proctoring/internal/auth"
	"example.com/ielts-proctoring/internal/platform/apperrors"
	"example.com/ielts-proctoring/internal/platform/httpx"
	"github.com/go-chi/chi/v5"
)

func attemptAccessResumeHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		bearer, ok := requireBearer(w, r)
		if !ok {
			return
		}
		if app.Attempts == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Exam service is unavailable."))
			return
		}
		out, err := app.Attempts.ResumeAccess(r.Context(), bearer, chi.URLParam(r, "attemptID"))
		if err != nil {
			httpx.WriteError(w, r, MapDBError(err))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, out)
	}
}

func attemptSubmissionReceiptHandler(app *App) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		bearer, ok := requireBearer(w, r)
		if !ok {
			return
		}
		if app.Attempts == nil {
			httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Exam service is unavailable."))
			return
		}
		attemptID := chi.URLParam(r, "attemptID")
		receipt, err := app.Attempts.SubmissionReceipt(r.Context(), bearer, attemptID, r.URL.Query().Get("submissionId"))
		if err != nil {
			httpx.WriteError(w, r, MapDBError(err))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, receipt)
	}
}

// Projection reads may use a sitting grant without account cookies. This
// request-local identity is deliberately not installed as SessionOf: it cannot
// authorize registration, transfer requests, or account/staff operations.
func requireStudentProjectionIdentity(w http.ResponseWriter, r *http.Request, app *App) *auth.Session {
	sess, err := studentProjectionIdentity(w, r, app)
	if err != nil {
		writeAttemptVerificationError(w, r, err)
	}
	return sess
}

// Only the session resume handler can turn a rejected bearer into a
// completion acknowledgement. No rejected bearer produces a session.
func studentProjectionIdentity(w http.ResponseWriter, r *http.Request, app *App) (*auth.Session, error) {
	if r.Header.Get("Authorization") == "" {
		return requireStudentDeps(w, r, app), nil
	}
	bearer, ok := requireBearer(w, r)
	if !ok {
		return nil, nil
	}
	claims, err := verifyAttemptReadBearer(app, r, bearer)
	if err != nil {
		return nil, err
	}
	if claims.CredentialPolicy != auth.ExamCredentialSitting || claims.ScheduleID != chi.URLParam(r, "scheduleID") {
		httpx.WriteError(w, r, apperrors.New(apperrors.CodeForbidden, "This credential cannot read the requested exam sitting."))
		return nil, nil
	}
	if app.Student == nil || app.DB == nil {
		httpx.WriteError(w, r, apperrors.New(apperrors.CodeServiceUnavailable, "Student service is unavailable."))
		return nil, nil
	}
	return &auth.Session{UserID: claims.UserID, Role: auth.RoleStudent, AttemptCredential: &claims}, nil
}

// Legacy SAT Back to dashboard revoked all sessions after submission. A
// signed, unexpired record of that exact logout can only confirm the earlier
// submission. Never return a projection, score, identity, or new credential.
func submittedBeforeLogout(app *App, r *http.Request) (bool, error) {
	now := time.Now().UTC()
	c, err := auth.VerifyAttemptTokenStateless(app.Config, now, bearerOf(r))
	if err != nil || c.CredentialPolicy != auth.ExamCredentialSitting || c.TokenID == "" ||
		c.ScheduleID != chi.URLParam(r, "scheduleID") || c.LeaseEpoch == nil ||
		c.ClientSessionID == "" || c.ClientSessionID != r.URL.Query().Get("clientSessionId") {
		return false, nil
	}
	// revoked_at has second precision, whereas submitted_at stores microseconds.
	var confirmed bool
	err = app.DB.QueryRowContext(r.Context(), `SELECT EXISTS (
        SELECT 1 FROM attempt_sessions
        JOIN student_attempts a ON a.id = attempt_sessions.attempt_id
          AND a.user_id = attempt_sessions.user_id AND a.schedule_id = attempt_sessions.schedule_id
        JOIN exam_schedules s ON s.id = a.schedule_id AND s.provider_key = 'sat'
        WHERE attempt_sessions.token_id = ? AND attempt_sessions.user_id = ?
          AND attempt_sessions.schedule_id = ? AND attempt_sessions.attempt_id = ?
          AND attempt_sessions.client_session_id = ? AND attempt_sessions.credential_policy = ?
          AND attempt_sessions.lease_epoch = ? AND a.lease_epoch = attempt_sessions.lease_epoch
          AND attempt_sessions.revocation_reason = 'logout_all' AND attempt_sessions.expires_at > ?
          AND a.delivery_status = 'submitted' AND a.submitted_at < attempt_sessions.revoked_at + INTERVAL 1 SECOND
          AND COALESCE(a.proctor_status, 'active') <> 'terminated' AND `+auth.ActiveAttemptPrincipalSQL+`
    )`, c.TokenID, c.UserID, c.ScheduleID, c.AttemptID, c.ClientSessionID, c.CredentialPolicy, *c.LeaseEpoch, now).Scan(&confirmed)
	return confirmed, err
}
