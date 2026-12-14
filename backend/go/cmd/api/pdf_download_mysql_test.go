package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"example.com/ielts-proctoring/internal/answeredpdf"
	"example.com/ielts-proctoring/internal/auth"
	"example.com/ielts-proctoring/internal/delivery"
	"example.com/ielts-proctoring/internal/media"
	"example.com/ielts-proctoring/internal/platform/config"
	"example.com/ielts-proctoring/internal/platform/objectstore"
	"example.com/ielts-proctoring/internal/platform/tx"
	"example.com/ielts-proctoring/internal/results"
	"example.com/ielts-proctoring/internal/satpdflayout"
	"example.com/ielts-proctoring/internal/satwordvault"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/pdfcpu/pdfcpu/pkg/api"
)

func TestPreparedPDFRoutesMySQL(t *testing.T) {
	dist := os.Getenv("ANSWEREDPDF_DIST")
	if dist == "" {
		t.Skip("ANSWEREDPDF_DIST not set; requires built frontend and Chromium")
	}
	f := newSATV2CompletionFixture(t)
	if err := f.submit(t.Context()); err != nil {
		t.Fatal(err)
	}
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := f.db.ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec("UPDATE exam_schedules SET sat_session_mode='classroom' WHERE id=?", f.scheduleID)
	exec("UPDATE exam_entities SET sat_score_report_enabled=TRUE WHERE id=(SELECT exam_id FROM student_attempts WHERE id=?)", f.attemptID)
	// Well-formed printable content independent of the completion fixture's
	// intentionally minimal scoring revisions.
	exec(`UPDATE assessment_question_revisions qr JOIN assessment_exam_questions eq ON eq.question_revision_id=qr.id JOIN assessment_modules m ON m.id=eq.module_id JOIN assessment_sections s ON s.id=m.section_id SET qr.prompt='{"version":1,"nodes":[{"type":"paragraph","id":"prompt","text":"Select an answer."}]}', qr.answer_definition='{"kind":"single_choice","correctOptionId":"B","options":[{"id":"A","content":{"version":1,"nodes":[{"type":"paragraph","id":"a","text":"First"}]}},{"id":"B","content":{"version":1,"nodes":[{"type":"paragraph","id":"b","text":"Second"}]}}]}' WHERE s.exam_version_id=(SELECT published_version_id FROM student_attempts WHERE id=?)`, f.attemptID)
	cfg := config.Load()
	cfg.AuthSecret = submitTestSecret
	cfg.CookieSecure = true
	runner := tx.NewRunner(f.db)
	store := objectstore.NewLocalStore(t.TempDir())
	app := &App{Config: cfg, DB: f.db, Delivery: delivery.NewService(f.db, runner), Results: results.NewService(f.db), Media: media.NewService(f.db, runner, store), PDFExports: answeredpdf.NewExports(f.db, store), AnsweredPDF: answeredpdf.New(frontendHandler(dist), 1)}
	router := chi.NewRouter()
	router.Post("/api/v1/sat-answered-pdf/schedules/{scheduleID}/prepare", prepareAnsweredPDFHandler(app, true))
	router.Post("/api/v1/sat-answered-pdf/attempts/{attemptID}/prepare", prepareAnsweredPDFHandler(app, false))
	router.Get("/api/v1/sat-answered-pdf/downloads/{exportID}", downloadAnsweredPDFHandler(app))
	router.Head("/api/v1/sat-answered-pdf/downloads/{exportID}", downloadAnsweredPDFHandler(app))
	credentialAt := time.Now().UTC()
	staff := &auth.Session{ID: "staff-session", UserID: "staff-user", Role: auth.RoleAdmin,
		Proof: auth.SessionProof{Source: auth.SessionSourceAccount}, ExpiresAt: credentialAt.Add(time.Hour),
		CredentialAuthenticatedAt: &credentialAt, ValidatedAt: credentialAt}
	request := func(method, path, body string, cookie *http.Cookie, staffSession bool, status int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if method == http.MethodPost {
			req.Header.Set("Authorization", "Bearer "+f.bearer)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		if staffSession {
			req = req.WithContext(context.WithValue(req.Context(), sessionCtxKey, staff))
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != status {
			t.Fatalf("%s %s: %d want %d: %s", method, path, rec.Code, status, rec.Body.String())
		}
		return rec
	}
	prepare := func(staffSession bool) (answeredpdf.PreparedExport, *http.Cookie) {
		t.Helper()
		path := "/api/v1/sat-answered-pdf/schedules/" + f.scheduleID + "/prepare"
		if staffSession {
			path = "/api/v1/sat-answered-pdf/attempts/" + f.attemptID + "/prepare"
		}
		rec := request("POST", path, `{"view":null}`, nil, staffSession, 200)
		var prepared answeredpdf.PreparedExport
		if err := json.Unmarshal(rec.Body.Bytes(), &prepared); err != nil {
			t.Fatal(err)
		}
		cookies := rec.Result().Cookies()
		if len(cookies) != 1 {
			t.Fatalf("missing binding cookie %v", cookies)
		}
		cookie := cookies[0]
		if cookie.Path != prepared.DownloadURL || !cookie.HttpOnly || !cookie.Secure || cookie.SameSite != http.SameSiteStrictMode || len(cookie.Value) != 64 || cookie.MaxAge > 300 || cookie.MaxAge < 295 {
			t.Fatalf("unsafe cookie %+v", cookie)
		}
		if prepared.SizeBytes <= 0 || !strings.HasSuffix(prepared.Filename, " - Answered exam.pdf") || strings.Contains(prepared.DownloadURL, f.bearer) || time.Until(prepared.ExpiresAt) > 5*time.Minute {
			t.Fatalf("bad metadata %+v", prepared)
		}
		return prepared, cookie
	}
	prepared, cookie := prepare(false)
	request("GET", prepared.DownloadURL, "", nil, false, 404)
	downloaded := request("GET", prepared.DownloadURL, "", cookie, false, 200)
	if !bytes.HasPrefix(downloaded.Body.Bytes(), []byte("%PDF")) || int64(downloaded.Body.Len()) != prepared.SizeBytes || downloaded.Header().Get("Content-Length") != strconv.FormatInt(prepared.SizeBytes, 10) {
		t.Fatal("incomplete download")
	}
	head := request("HEAD", prepared.DownloadURL, "", cookie, false, 200)
	if head.Body.Len() != 0 {
		t.Fatal("HEAD transferred a body")
	}
	again := request("GET", prepared.DownloadURL, "", cookie, false, 200)
	if !bytes.Equal(downloaded.Body.Bytes(), again.Body.Bytes()) {
		t.Fatal("repeated download changed")
	}
	// Re-check the original entitlement and attempt session on each read.
	exec("UPDATE exam_entities SET sat_score_report_enabled=FALSE WHERE id=(SELECT exam_id FROM student_attempts WHERE id=?)", f.attemptID)
	request("GET", prepared.DownloadURL, "", cookie, false, 403)
	exec("UPDATE exam_entities SET sat_score_report_enabled=TRUE WHERE id=(SELECT exam_id FROM student_attempts WHERE id=?)", f.attemptID)
	exec("UPDATE attempt_sessions SET revoked_at=UTC_TIMESTAMP(6) WHERE attempt_id=?", f.attemptID)
	request("GET", prepared.DownloadURL, "", cookie, false, 404)
	exec("UPDATE attempt_sessions SET revoked_at=NULL WHERE attempt_id=?", f.attemptID)
	replacement, replacementCookie := prepare(false)
	request("GET", prepared.DownloadURL, "", cookie, false, 404)
	if _, err := app.PDFExports.Cleanup(t.Context(), 100); err != nil {
		t.Fatal(err)
	}
	request("GET", replacement.DownloadURL, "", replacementCookie, false, 200)
	exec("UPDATE sat_pdf_exports SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE attempt_id=?", f.attemptID)
	request("GET", replacement.DownloadURL, "", replacementCookie, false, 404)
	if _, err := app.PDFExports.Cleanup(t.Context(), 100); err != nil {
		t.Fatal(err)
	}
	// A layout saved after the attempt completed applies to a new real
	// student preparation. The original artifact is the page-count control.
	app.PDFLayouts = satpdflayout.New(f.db, store)
	var examID string
	if err := f.db.QueryRow("SELECT exam_id FROM student_attempts WHERE id=?", f.attemptID).Scan(&examID); err != nil {
		t.Fatal(err)
	}
	var artwork bytes.Buffer
	if err := png.Encode(&artwork, image.NewRGBA(image.Rect(0, 0, 43, 27))); err != nil {
		t.Fatal(err)
	}
	asset, err := app.PDFLayouts.Upload(t.Context(), examID, nil, "slide", "Orientation.png", "image/png", artwork.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = f.db.Exec("DELETE FROM sat_exam_pdf_assets WHERE exam_id=?", examID) })
	_, err = app.PDFLayouts.Save(t.Context(), examID, staff.UserID, nil, 0, satpdflayout.Layout{
		Slides: []satpdflayout.Slide{
			{ID: uuid.NewString(), AssetID: asset.ID, Target: satpdflayout.Target{Kind: "cover"}, Side: "after", Description: "Orientation slide"},
			{ID: uuid.NewString(), AssetID: asset.ID, Target: satpdflayout.Target{Kind: "answerKey"}, Side: "after", Description: "Conditional key slide"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	custom, customCookie := prepare(false)
	customPDF := request("GET", custom.DownloadURL, "", customCookie, false, 200)
	basePages, err := api.PageCount(t.Context(), bytes.NewReader(downloaded.Body.Bytes()), nil)
	if err != nil {
		t.Fatal(err)
	}
	pages, err := api.PageCount(t.Context(), bytes.NewReader(customPDF.Body.Bytes()), nil)
	if err != nil || pages != basePages+1 {
		t.Fatalf("answer-only PDF with layout has %d pages, want %d: %v", pages, basePages+1, err)
	}
	exec("UPDATE sat_pdf_exports SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE attempt_id=?", f.attemptID)
	if _, err := app.PDFExports.Cleanup(t.Context(), 100); err != nil {
		t.Fatal(err)
	}
	staffPrepared, staffCookie := prepare(true)
	request("GET", staffPrepared.DownloadURL, "", staffCookie, false, 401)
	request("GET", staffPrepared.DownloadURL, "", staffCookie, true, 200)
	var objectKey string
	if err := f.db.QueryRow("SELECT object_key FROM sat_pdf_exports WHERE attempt_id=?", f.attemptID).Scan(&objectKey); err != nil {
		t.Fatal(err)
	}
	if err := store.Delete(t.Context(), objectKey); err != nil {
		t.Fatal(err)
	}
	request("GET", staffPrepared.DownloadURL, "", staffCookie, true, 404)
	// A pre-deployment logout has no usable attempt bearer. Verify the original
	// browser independently, including on reads after the teacher changes policy.
	secret := strings.Repeat("ab", 32)
	address, err := practiceEntryAddress(f.scheduleID, secret)
	if err != nil {
		t.Fatal(err)
	}
	var writer string
	if err := f.db.QueryRow("SELECT active_client_session_id FROM student_attempts WHERE id=?", f.attemptID).Scan(&writer); err != nil {
		t.Fatal(err)
	}
	exec("UPDATE users SET email=? WHERE id=(SELECT user_id FROM student_attempts WHERE id=?)", address, f.attemptID)
	exec("UPDATE attempt_sessions SET revoked_at=UTC_TIMESTAMP(6),revocation_reason='logout_all',credential_policy='sitting_v1', lease_epoch=1 WHERE attempt_id=?", f.attemptID)
	exec("INSERT INTO sat_activity_policies(schedule_id,policy_revision,report_visible,include_answer_key_in_pdf) VALUES (?,1,true,true)", f.scheduleID)
	path := "/api/v1/sat-answered-pdf/schedules/" + f.scheduleID + "/prepare"
	f.bearer = "completion." + secret + ".wrong"
	request("POST", path, `{}`, nil, false, 403)
	f.bearer = "completion." + secret + "." + writer
	request("POST", path+"?attemptId=other", `{}`, nil, false, 403)
	recovered := func() (answeredpdf.PreparedExport, *http.Cookie) {
		rec := request("POST", path, `{"view":null,"includeAnswerKey":true}`, nil, false, 200)
		var p answeredpdf.PreparedExport
		if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
			t.Fatal(err)
		}
		return p, rec.Result().Cookies()[0]
	}
	keyed, kc := recovered()
	keyedDoc := request("GET", keyed.DownloadURL, "", kc, false, 200)
	if n, err := api.PageCount(t.Context(), bytes.NewReader(keyedDoc.Body.Bytes()), nil); err != nil || n <= pages {
		t.Fatalf("missing key pages: %d %v", n, err)
	}
	exec("UPDATE sat_activity_policies SET include_answer_key_in_pdf=false WHERE schedule_id=?", f.scheduleID)
	request("GET", keyed.DownloadURL, "", kc, false, 404)
	plain, pc := recovered()
	plainDoc := request("GET", plain.DownloadURL, "", pc, false, 200)
	if n, err := api.PageCount(t.Context(), bytes.NewReader(plainDoc.Body.Bytes()), nil); err != nil || n != pages {
		t.Fatalf("wrong answer-only pages: %d %v", n, err)
	}
	exec("UPDATE sat_activity_policies SET report_visible=FALSE WHERE schedule_id=?", f.scheduleID)
	request("GET", plain.DownloadURL, "", pc, false, 403)
	exec("UPDATE sat_activity_policies SET report_visible=TRUE WHERE schedule_id=?", f.scheduleID)
	exec("UPDATE attempt_sessions SET revocation_reason='security_reset' WHERE attempt_id=?", f.attemptID)
	request("GET", plain.DownloadURL, "", pc, false, 404)
	exec("UPDATE sat_pdf_exports SET expires_at=UTC_TIMESTAMP(6)-INTERVAL 1 SECOND WHERE attempt_id=?", f.attemptID)
	// Missing media must leave no usable new grant or partial file.
	exec(`UPDATE assessment_question_revisions qr JOIN assessment_exam_questions eq ON eq.question_revision_id=qr.id JOIN assessment_modules m ON m.id=eq.module_id JOIN assessment_sections s ON s.id=m.section_id SET qr.prompt='{"version":2,"nodes":[],"document":{"type":"doc","content":[{"type":"image","attrs":{"assetId":"missing-asset","alt":"Missing"}}]}}' WHERE s.exam_version_id=(SELECT published_version_id FROM student_attempts WHERE id=?)`, f.attemptID)
	// A fresh service sees the changed fixture rather than its immutable version cache.
	app.Delivery = delivery.NewService(f.db, runner)
	failed := request("POST", "/api/v1/sat-answered-pdf/attempts/"+f.attemptID+"/prepare", `{"view":null}`, nil, true, 422)
	if len(failed.Result().Cookies()) != 0 {
		t.Fatal("incomplete paper issued a cookie")
	}
	var ready int
	if err := f.db.QueryRow("SELECT COUNT(*) FROM sat_pdf_exports WHERE attempt_id=? AND expires_at>UTC_TIMESTAMP(6)", f.attemptID).Scan(&ready); err != nil || ready != 0 {
		t.Fatalf("incomplete paper left a current export: %d %v", ready, err)
	}
	if _, err := app.PDFExports.Cleanup(t.Context(), 100); err != nil {
		t.Fatal(err)
	}
}

// The staff paper a teacher opens from the response panel is the same artifact
// as the student's, so it carries the same appendix. It used to skip it, which
// made the two downloads silently disagree.
func TestAnsweredPDFWordVaultCoversStaffDownloadsMySQL(t *testing.T) {
	ctx := t.Context()
	f := newSATV2CompletionFixture(t)
	app := &App{DB: f.db}

	var versionID, questionID, moduleKey string
	if err := f.db.QueryRowContext(ctx, "SELECT published_version_id FROM student_attempts WHERE id = ?", f.attemptID).Scan(&versionID); err != nil {
		t.Fatal(err)
	}
	if err := f.db.QueryRowContext(ctx, `SELECT eq.question_id, m.module_key
		FROM assessment_exam_questions eq
		JOIN assessment_modules m ON m.id = eq.module_id
		JOIN assessment_sections s ON s.id = m.section_id
		WHERE s.exam_version_id = ?
		ORDER BY s.display_order, m.display_order, eq.display_order, eq.id LIMIT 1`, versionID).Scan(&questionID, &moduleKey); err != nil {
		t.Fatal(err)
	}
	if err := satwordvault.Replace(ctx, f.db, versionID, []satwordvault.Entry{{
		ModuleKey: moduleKey, QuestionID: questionID,
		Word: "adapt", Thai: "ปรับตัว", Definition: "To adjust to new conditions.", Example: "We adapt.",
	}}); err != nil {
		t.Fatal(err)
	}

	words, err := answeredPDFWordVault(ctx, app, &delivery.AnsweredExam{VersionID: versionID})
	if err != nil || len(words) != 1 || words[0].Word != "adapt" {
		t.Fatalf("staff answered PDF lost the word vault: %+v %v", words, err)
	}

	// A reference the version can no longer resolve refuses the print instead of
	// printing a word against the wrong question.
	if err := satwordvault.Replace(ctx, f.db, versionID, []satwordvault.Entry{{
		ModuleKey: moduleKey, QuestionID: "missing-question",
		Word: "adapt", Thai: "ปรับตัว", Definition: "To adjust to new conditions.", Example: "We adapt.",
	}}); err != nil {
		t.Fatal(err)
	}
	if _, err := answeredPDFWordVault(ctx, app, &delivery.AnsweredExam{VersionID: versionID}); !errors.Is(err, answeredpdf.ErrNotPrintable) {
		t.Fatalf("stale vocabulary must refuse the print: %v", err)
	}
}
