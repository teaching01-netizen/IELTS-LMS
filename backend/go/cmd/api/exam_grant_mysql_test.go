package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"example.com/ielts-proctoring/internal/attempts"
	"example.com/ielts-proctoring/internal/auth"
	"example.com/ielts-proctoring/internal/platform/clock"
	"example.com/ielts-proctoring/internal/platform/config"
	"example.com/ielts-proctoring/internal/platform/crypto"
	"example.com/ielts-proctoring/internal/platform/tx"
	"github.com/google/uuid"
)

func TestExamGrantConcurrentResumeRetainsIdentityAcrossLoginExpiryMySQL(t *testing.T) {
	f, _ := readyContinuityIELTS(t)
	c := f.candidates[0]
	app := continuityApp(f)
	app.Config.ExamAccessEnabled = true
	app.Config.ExamAccessMaxHours = 12
	accountID, cookie, _, err := auth.CreateSession(context.Background(), f.db, app.Config, c.UserID, auth.RoleStudent, auth.SessionProof{Source: auth.SessionSourceAccount}, nil, nil, time.Now().UTC())
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Exec("DELETE FROM attempt_sessions WHERE attempt_id = ?", c.AttemptID); err != nil {
		t.Fatal(err)
	}
	issue := func() (string, time.Time, error) {
		var token string
		var expiry time.Time
		err := tx.NewRunner(f.db).WithTxRCRetry(context.Background(), 3, func(ctx context.Context, q tx.Tx) error {
			var id string
			if err := q.QueryRowContext(ctx, "SELECT id FROM student_attempts WHERE id = ? FOR UPDATE", c.AttemptID).Scan(&id); err != nil {
				return err
			}
			var now time.Time
			if err := q.QueryRowContext(ctx, "SELECT UTC_TIMESTAMP(6)").Scan(&now); err != nil {
				return err
			}
			var err error
			token, expiry, err = auth.IssueExamGrantTx(ctx, q, app.Config, c.UserID, f.scheduleID, c.AttemptID, c.ClientSessionID, nil, 1, now, auth.ExamGrantOptions{AccountSessionID: accountID})
			return err
		})
		return token, expiry, err
	}
	token, expiry, err := issue()
	if err != nil {
		t.Fatal(err)
	}
	// The older same-owner takeover endpoint must not shorten or rotate a
	// sitting grant even when an older client invokes it.
	takeover, err := app.Attempts.Takeover(context.Background(), token, c.AttemptID, c.ClientSessionID, "same browser retry")
	if err != nil {
		t.Fatal(err)
	}
	if takeover.Token != token || !takeover.ExpiresAt.Equal(expiry) || takeover.CredentialPolicy != auth.ExamCredentialSitting {
		t.Fatal("legacy takeover changed a sitting grant")
	}
	// Turning off NEW issuance must never downgrade a grant already in use.
	app.Config.ExamAccessEnabled = false
	var wg sync.WaitGroup
	errors := make(chan error, 20)
	tokens := make(chan string, 20)
	expiries := make(chan time.Time, 20)
	for range 20 {
		wg.Add(1)
		go func() { defer wg.Done(); tok, exp, err := issue(); tokens <- tok; expiries <- exp; errors <- err }()
	}
	wg.Wait()
	close(errors)
	close(tokens)
	close(expiries)
	for err := range errors {
		if err != nil {
			t.Fatal(err)
		}
	}
	for resumed := range tokens {
		if resumed != token {
			t.Fatal("resume rotated the credential")
		}
	}
	for exp := range expiries {
		if !exp.Equal(expiry) {
			t.Fatal("resume extended the deadline")
		}
	}
	if _, err = f.db.Exec("UPDATE user_sessions SET expires_at = UTC_TIMESTAMP(6) - INTERVAL 1 SECOND WHERE id = ?", accountID); err != nil {
		t.Fatal(err)
	}
	router := BuildRouter(app)
	req := httptest.NewRequest(http.MethodPost, "/api/v2/student/attempts/"+c.AttemptID+"/access:resume", nil)
	req.AddCookie(&http.Cookie{Name: app.Config.EffectiveSessionCookieName(), Value: cookie})
	req.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	var access attempts.Access
	if err = json.Unmarshal(rec.Body.Bytes(), &access); err != nil {
		t.Fatal(err)
	}
	if rec.Code != 200 || access.AttemptToken != token || access.CredentialPolicy != auth.ExamCredentialSitting {
		t.Fatalf("resume after account expiry: %d %+v", rec.Code, access)
	}
	// Reload/content projections use the same narrowly scoped grant, never a
	// fabricated account session or a candidate-ID-only recovery shortcut.
	for _, suffix := range []string{"", "/static", "/live"} {
		projection := httptest.NewRequest(http.MethodGet, "/api/v1/student/sessions/"+f.scheduleID+suffix+"?clientSessionId="+c.ClientSessionID, nil)
		projection.Header.Set("Authorization", "Bearer "+token)
		projection.AddCookie(&http.Cookie{Name: app.Config.EffectiveSessionCookieName(), Value: cookie})
		out := httptest.NewRecorder()
		router.ServeHTTP(out, projection)
		if out.Code != 200 {
			t.Fatalf("projection %s with expired login: %d %s", suffix, out.Code, out.Body.String())
		}
	}
	rec = continuitySave(t, router, c, f.questions["reading"][0], token, app.Config.EffectiveSessionCookieName(), cookie)
	if rec.Code != 200 {
		t.Fatalf("save after login expiry: %d %s", rec.Code, rec.Body.String())
	}
	// Advance only the authorization clock: this proves the credential remains
	// usable after four hours, not that browser/network behavior has been soaked.
	later := attempts.NewService(tx.NewRunner(f.db), clock.FixedAt(time.Now().UTC().Add(4*time.Hour)), []byte(submitTestSecret))
	if _, err = later.ResumeAccess(context.Background(), token, c.AttemptID); err != nil {
		t.Fatalf("four-hour grant continuity: %v", err)
	}
	var count int
	if err = f.db.QueryRow("SELECT COUNT(*) FROM attempt_sessions WHERE attempt_id = ?", c.AttemptID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatalf("concurrent resume created %d grants", count)
	}
}

func TestExamGrantReceiptReadIncludesCommittedFinalAcknowledgementsMySQL(t *testing.T) {
	f, svc := readyContinuityIELTS(t)
	c := f.candidates[0]
	endIELTSSectionsForSubmit(t, f.db, "a.id = ?", c.AttemptID)
	command := attempts.SubmitCommand{AttemptID: c.AttemptID, LeaseEpoch: 1, ExpectedControlEpoch: 1, SubmissionID: uuid.NewString(), ActorKind: "student", FinalCommands: ieltsBudgetCommands("receipt-final", f.questions["reading"], "B")}
	submitted, err := svc.saver.Submit(context.Background(), c.Token, command, v2Resolver{}, v2Locker{}, v2ProviderResolver{}, svc.sealer)
	if err != nil {
		t.Fatal(err)
	}
	router := BuildRouter(continuityApp(f))
	req := httptest.NewRequest(http.MethodGet, "/api/v2/student/attempts/"+c.AttemptID+"/submission-receipt?submissionId="+command.SubmissionID, nil)
	req.Header.Set("Authorization", "Bearer "+c.Token)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	var receipt attempts.ReceiptSnapshot
	if err = json.Unmarshal(rec.Body.Bytes(), &receipt); err != nil {
		t.Fatal(err)
	}
	if rec.Code != 200 || receipt.FinalResponseDigest != submitted.FinalDigest || receipt.Status != "submitted" || len(receipt.Acknowledgements) != 1 {
		t.Fatalf("durable receipt: %d %+v", rec.Code, receipt)
	}
	if receipt.Acknowledgements[0].WriteID != command.FinalCommands[0].WriteID || receipt.Acknowledgements[0].CanonicalResponse.Answer != "B" {
		t.Fatalf("lost final acknowledgement: %+v", receipt.Acknowledgements)
	}
	claims, err := crypto.VerifyAttemptToken([]byte(submitTestSecret), time.Now().UTC(), c.Token)
	if err != nil {
		t.Fatal(err)
	}
	claims.Exp = time.Now().Add(-time.Second).Unix()
	expired, err := crypto.SignAttemptToken([]byte(submitTestSecret), claims)
	if err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, req.URL.String(), nil)
	req.Header.Set("Authorization", "Bearer "+expired)
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != 401 {
		t.Fatalf("expired credential read receipt: %d", rec.Code)
	}
	var seals int
	if err = f.db.QueryRow("SELECT COUNT(*) FROM attempt_terminalizations WHERE attempt_id = ?", c.AttemptID).Scan(&seals); err != nil {
		t.Fatal(err)
	}
	if seals != 1 {
		t.Fatalf("receipt read resealed attempt: %d", seals)
	}
}

func TestExamGrantBrowserLogoutDoesNotRevokeAnotherDeviceMySQL(t *testing.T) {
	f := seedIELTSLoadFixture(t, 2, 1, []string{"reading"}, 1)
	cfg := continuityApp(f).Config
	cfg.ExamAccessEnabled = true
	cfg.ExamAccessMaxHours = 12
	user := f.candidates[0].UserID
	cookies := make([]string, 2)
	tokens := make([]string, 2)
	for i, c := range f.candidates {
		if _, err := f.db.Exec("UPDATE student_attempts SET user_id = ? WHERE id = ?", user, c.AttemptID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.db.Exec("DELETE FROM attempt_sessions WHERE attempt_id = ?", c.AttemptID); err != nil {
			t.Fatal(err)
		}
		accountID, cookie, _, err := auth.CreateSession(context.Background(), f.db, cfg, user, auth.RoleStudent, auth.SessionProof{Source: auth.SessionSourceAccount}, nil, nil, time.Now().UTC())
		if err != nil {
			t.Fatal(err)
		}
		cookies[i] = cookie
		err = tx.NewRunner(f.db).WithTxRC(context.Background(), func(ctx context.Context, q tx.Tx) error {
			var id string
			if err := q.QueryRowContext(ctx, "SELECT id FROM student_attempts WHERE id = ? FOR UPDATE", c.AttemptID).Scan(&id); err != nil {
				return err
			}
			var err error
			tokens[i], _, err = auth.IssueExamGrantTx(ctx, q, cfg, user, c.ScheduleID, c.AttemptID, c.ClientSessionID, nil, 1, time.Now().UTC(), auth.ExamGrantOptions{AccountSessionID: accountID})
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := auth.RevokeBrowserSessionWithCache(context.Background(), f.db, nil, cookies[0], time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	if _, err := auth.VerifyAttemptRead(context.Background(), f.db, cfg, time.Now().UTC(), tokens[0]); err == nil {
		t.Fatal("logout left browser's exam grant active")
	}
	if _, err := auth.VerifyAttemptRead(context.Background(), f.db, cfg, time.Now().UTC(), tokens[1]); err != nil {
		t.Fatalf("logout revoked another device: %v", err)
	}
	if session, err := auth.LookupSession(context.Background(), f.db, cfg, cookies[1]); err != nil || session == nil {
		t.Fatalf("other account session was revoked: %v", err)
	}
}

func TestSATCompletionAfterLogoutAllMySQL(t *testing.T) {
	db := staleETagTestDB(t)
	schedule, attempt, _, _, _ := seedStaleETagExam(t, db)
	ctx := context.Background()
	user := uuid.NewString()
	const writer = "sat-original-browser"
	secret := strings.Repeat("ab", 32)
	address, err := practiceEntryAddress(schedule, secret)
	if err != nil {
		t.Fatal(err)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO users (id,email,display_name,role,state,organization_id) VALUES (?,?,'SAT student','student','active','stale-etag-org')`, user, address)
	t.Cleanup(func() {
		exec("DELETE FROM attempt_sessions WHERE attempt_id=?", attempt)
		exec("UPDATE student_attempts SET user_id=NULL WHERE id=?", attempt)
		exec("DELETE FROM users WHERE id=?", user)
	})
	exec("UPDATE student_attempts SET user_id=?,active_client_session_id=? WHERE id=?", user, writer, attempt)
	cfg := config.Load()
	cfg.AuthSecret = submitTestSecret
	cfg.ExamAccessEnabled = true
	cfg.ExamAccessMaxHours = 12
	var token string
	err = tx.NewRunner(db).WithTxRCRetry(ctx, 3, func(ctx context.Context, q tx.Tx) error {
		var err error
		token, _, err = auth.IssueExamGrantTx(ctx, q, cfg, user, schedule, attempt, writer, nil, 1, time.Now().UTC(), auth.ExamGrantOptions{})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	router := BuildRouter(BuildApp(cfg, db))
	probe := func(url, proof string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, url, nil)
		req.Header.Set("Authorization", "Bearer "+proof)
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}
	normal := "/api/v1/student/sessions/" + schedule + "?refreshAttemptCredential=true&clientSessionId=" + writer
	path := normal + "&acceptCompletion=true"
	deny := func(url, proof string) {
		t.Helper()
		rec := probe(url, proof)
		if rec.Code != 403 || decodeCode(t, rec) != "EXAM_ACCESS_REVOKED" {
			t.Fatalf("expected recovery, got %d %s", rec.Code, rec.Body.String())
		}
	}
	exec("UPDATE student_attempts SET delivery_status='submitted',phase='post-exam',final_submission='{}',submitted_at=UTC_TIMESTAMP(6) WHERE id=?", attempt)
	if err := auth.RevokeAllSessions(ctx, db, user, "logout_all", time.Now().UTC()); err != nil {
		t.Fatal(err)
	}
	rec := probe(path, token)
	var data map[string]any
	if rec.Code != 200 || rec.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(rec.Body.Bytes(), &data) != nil || len(data) != 1 || data["completionConfirmed"] != true {
		t.Fatalf("expected only a completion acknowledgement, got %d %s", rec.Code, rec.Body.String())
	}
	reportPath := "/api/v1/sat/practice/schedules/" + schedule + "/completion-report"
	proof := secret + "." + writer
	denyReport := func(proof string) {
		t.Helper()
		if r := probe(reportPath+"?result=true", proof); r.Code != 403 {
			t.Fatalf("expected denied report, got %d", r.Code)
		}
	}
	if r := probe(reportPath, proof); r.Code != 200 || r.Header().Get("Set-Cookie") != "" || r.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("expected read-only policy, got %d", r.Code)
	}
	denyReport(token)
	denyReport(secret + ".wrong-browser")
	denyReport(strings.Repeat("cd", 32) + "." + writer)
	exec("UPDATE attempt_sessions SET revocation_reason='explicit_logout_all' WHERE attempt_id=?", attempt)
	denyReport(proof)
	exec("UPDATE attempt_sessions SET revocation_reason='logout_all' WHERE attempt_id=?", attempt)
	deny(normal, token)
	deny(strings.Replace(path, writer, "other-browser", 1), token)
	deny(strings.Replace(path, schedule, uuid.NewString(), 1), token)
	if rec := probe(path, token+"invalid"); rec.Code < 400 {
		t.Fatal("accepted invalid signature")
	}
	exec("UPDATE users SET state='disabled' WHERE id=?", user)
	denyReport(proof)
	deny(path, token)
	exec("UPDATE users SET state='active' WHERE id=?", user)
	exec("UPDATE attempt_sessions SET expires_at=UTC_TIMESTAMP()-INTERVAL 1 SECOND WHERE attempt_id=?", attempt)
	deny(path, token)
	exec("UPDATE attempt_sessions SET expires_at=UTC_TIMESTAMP()+INTERVAL 1 HOUR, revocation_reason='security_reset' WHERE attempt_id=?", attempt)
	denyReport(proof)
	deny(path, token)
	exec("UPDATE attempt_sessions SET revocation_reason='logout_all' WHERE attempt_id=?", attempt)
	exec("UPDATE student_attempts SET proctor_status='terminated' WHERE id=?", attempt)
	denyReport(proof)
	deny(path, token)
	exec("UPDATE student_attempts SET proctor_status='active',submitted_at=UTC_TIMESTAMP(6)+INTERVAL 1 MINUTE WHERE id=?", attempt)
	deny(path, token)
	exec("UPDATE student_attempts SET delivery_status='running',submitted_at=NULL,final_submission=NULL,phase='exam' WHERE id=?", attempt)
	denyReport(proof)
	deny(path, token)
}
