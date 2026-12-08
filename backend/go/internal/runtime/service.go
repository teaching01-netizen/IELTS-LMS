// Package runtime owns the cohort session clock: exam_session_runtimes plus
// exam_session_runtime_sections, and the V2 per-attempt deadline projection.
//
// State machines:
//
//	runtime status: not_started|live|paused|completed|cancelled
//	section status: locked|live|paused|completed
//	attempt phase: pre-check|lobby|exam|post-exam
//	attempt delivery: running|paused|submitted|terminated|locked|cancelled
//	attempt proctor: active|warned|paused|terminated
//
// Concurrency:
//
//	expected_runtime_revision + expected_active_section_key fences reject stale
//	proctor consoles with 409 "Runtime changed; refresh before retrying."
//	V2 lease/control epochs fence student response batches (see attempts).
//	pause/resume/extend/sync bump control_epoch+1 so in-flight writers fence.
//	Grace is server-side: server_now <= closing_grace_until is inclusive.
//	sync_v2 re-projects deadline=actual_start+(planned+extension)*60+paused and
//	 grace=+30s, only for protocol 2 non-terminal attempts.
//
// Lock order everywhere: attempt -> runtime -> section.
// Every mutating method locks schedule attempt rows BEFORE the runtime row
// and the runtime row BEFORE its section rows, matching terminalization and
// proctor lock discipline so student/proctor/worker writers cannot deadlock.
package runtime

import (
	"context"
	"database/sql"
	"encoding/json"
	"example.com/ielts-proctoring/internal/assessmentforms"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	examdomain "example.com/ielts-proctoring/internal/exams"
	"example.com/ielts-proctoring/internal/outbox"
	"example.com/ielts-proctoring/internal/platform/apperrors"
	"example.com/ielts-proctoring/internal/platform/tx"
)

// Runtime statuses.
const (
	StatusNotStarted = "not_started"
	StatusLive       = "live"
	StatusPaused     = "paused"
	StatusCompleted  = "completed"
	StatusCancelled  = "cancelled"
)

// Section statuses.
const (
	SectionLocked    = "locked"
	SectionLive      = "live"
	SectionPaused    = "paused"
	SectionCompleted = "completed"
)

// Attempt lifecycle vocabularies mirrored here for transition guards.
const (
	PhasePreCheck = "pre-check"
	PhaseLobby    = "lobby"
	PhaseExam     = "exam"
	PhasePostExam = "post-exam"
)

const (
	DeliveryRunning    = "running"
	DeliveryPaused     = "paused"
	DeliverySubmitted  = "submitted"
	DeliveryTerminated = "terminated"
	DeliveryLocked     = "locked"
	DeliveryCancelled  = "cancelled"
)

const (
	ProctorActive     = "active"
	ProctorWarned     = "warned"
	ProctorPaused     = "paused"
	ProctorTerminated = "terminated"
)

const (
	controlStartAction    = "start_runtime"
	controlPauseAction    = "pause_runtime"
	controlResumeAction   = "resume_runtime"
	controlCompleteAction = "complete_runtime"
)

// RevisionFence carries optimistic-concurrency expectations from the console.
// Either field may be nil (no expectation); a mismatch is a 409 with the
// stable message "Runtime changed; refresh before retrying."
type RevisionFence struct {
	ExpectedRuntimeRevision  *int64
	ExpectedActiveSectionKey *string
}

// StaleRuntimeError builds the 409 fence error.
func StaleRuntimeError() *apperrors.Error {
	return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime changed; refresh before retrying.", HTTPStatus: 409}
}

// CheckFence enforces expected_runtime_revision + expected_active_section_key.
func CheckFence(actualRevision int64, actualSectionKey *string, fence RevisionFence) error {
	if fence.ExpectedRuntimeRevision != nil && actualRevision != *fence.ExpectedRuntimeRevision {
		return StaleRuntimeError()
	}
	if fence.ExpectedActiveSectionKey != nil {
		want := *fence.ExpectedActiveSectionKey
		got := ""
		if actualSectionKey != nil {
			got = *actualSectionKey
		}
		if got != want {
			return StaleRuntimeError()
		}
	}
	return nil
}

// RuntimeRow is the locked runtime header.
type RuntimeRow struct {
	ID               string
	ScheduleID       string
	ExamID           string
	Status           string
	ActiveSectionKey *string
	Revision         int64
	TimingModel      string
}

// OutboxEnqueuer is the minimal in-tx outbox hook (runtime_changed).
type OutboxEnqueuer interface {
	EnqueueInTx(ctx context.Context, q tx.Tx, aggregateKind, aggregateID string, revision int64, eventFamily string, payload json.RawMessage) error
}

// SQLOutboxEnqueuer writes durable outbox rows in-tx.
type SQLOutboxEnqueuer struct{}

// EnqueueInTx inserts one outbox row in the caller's transaction.
func (SQLOutboxEnqueuer) EnqueueInTx(ctx context.Context, q tx.Tx, aggregateKind, aggregateID string, revision int64, eventFamily string, payload json.RawMessage) error {
	const ins = "INSERT INTO outbox_events (id, aggregate_kind, aggregate_id, revision, event_family, payload, created_at, publish_attempts) VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6), 0)"
	_, err := q.ExecContext(ctx, ins, uuid.NewString(), aggregateKind, aggregateID, revision, eventFamily, string(payload))
	return err
}

// Service owns the cohort clock transitions with constructor injection.
type Service struct {
	tx    *tx.Runner
	outbx OutboxEnqueuer
	// onCommitted fires after a runtime-mutating command commits (B2
	// snapshot invalidation). Nil disables (tests leave it unset).
	onCommitted func(scheduleID string)
	// outboxExecOnly skips wakeup-family INSERTs (B4.1 OUTBOX_EXEC_ONLY).
	outboxExecOnly bool
	// snapshots is the shared B2 cache backing the C3 poll view (nil = no
	// cache; every poll loads committed-read).
	snapshots      *SnapshotCache
	satHandoffMode string
}

// SetSATHandoffMode captures the configured policy when a new personal runtime starts.
func (s *Service) SetSATHandoffMode(mode string) *Service {
	s.satHandoffMode = "server_start"
	if mode == "client_start" {
		s.satHandoffMode = mode
	}
	return s
}

// SetOutboxExecOnly toggles B4.1 executable-only enqueueing (chainable).
func (s *Service) SetOutboxExecOnly(on bool) *Service {
	s.outboxExecOnly = on
	return s
}

// SetSnapshotInvalidator wires post-commit snapshot invalidation (B2).
// Callers (BuildApp) pass the shared SnapshotCache.Invalidate; nil clears.
func (s *Service) SetSnapshotInvalidator(fn func(scheduleID string)) *Service {
	s.onCommitted = fn
	return s
}

// SetSnapshotCache wires the shared B2 snapshot cache for the C3 poll view
// (chainable). Nil disables cache use (tests leave it unset: every poll
// loads committed-read, exactly one indexed row on the runtime header).
func (s *Service) SetSnapshotCache(c *SnapshotCache) *Service {
	s.snapshots = c
	return s
}

// invalidated runs the post-commit hook when set.
func (s *Service) invalidated(scheduleID string) {
	if s != nil && s.onCommitted != nil {
		s.onCommitted(scheduleID)
	}
}

// NewService builds the runtime service.
func NewService(runner *tx.Runner, outbx OutboxEnqueuer) *Service {
	if outbx == nil {
		outbx = SQLOutboxEnqueuer{}
	}
	return &Service{tx: runner, outbx: outbx}
}

// scheduleStatusScheduled is the only exam_schedules status a runtime may be
// opened from. (The runtime's own Status* constants above are a different
// vocabulary: a schedule is scheduled/live/completed/cancelled.)
const scheduleStatusScheduled = "scheduled"

// StartSchedule is the exam_schedules row Start locked before anything else,
// exactly as the planner receives it.
//
// Its published version is the ONLY version a runtime may be planned from.
// Reading it under the row lock, inside the transaction that flips the schedule
// live, is what turns "runtime plan describes the schedule's version" from a
// race a concurrent editor can lose for the whole cohort into an invariant:
// Start used to plan from a pre-transaction read, so a version switch that
// committed between that read and the live UPDATE left students loading V2
// content under a section/timing topology derived from V1.
type StartSchedule struct {
	ID                     string
	ExamID                 string
	ProviderKey            string
	SatTimingModel         string
	IeltsTimingModel       string
	SatStartMode           string
	PublishedVersionID     string
	Status                 string
	Revision               int64
	PlannedDurationMinutes int
}

// SatStartModeAccessCode mirrors satstartcode.ModeAccessCode; runtime sits
// below that package in the dependency order.
const SatStartModeAccessCode = "access_code"

// StartPlanner derives the cohort clock plan and timing model from the locked
// schedule row, reading through the SAME transaction handle Start writes with.
// It is injected so plan derivation stays owned by the schedules package while
// Start keeps ownership of the transaction boundary and the lock order.
type StartPlanner func(ctx context.Context, q tx.Tx, sch StartSchedule) (plan []PlanEntry, timingModel string, err error)

// LockScheduleRow acquires the schedule row FIRST and returns what it holds.
//
// Global lock order for every path that touches cohort state:
//
//	schedule -> registration -> attempt -> runtime -> section -> exam entity
//
// Check-in (CreateScheduleAttempt) and every schedule edit already lock the
// schedule first. A runtime command that locked attempts/runtime first and
// wrote the schedule LAST closed a cycle with check-in — B holds the schedule
// and waits for the runtime, A holds the runtime (and gap locks on the attempts
// index, which also block B's attempt INSERT) and waits for the schedule. InnoDB
// breaks that by failing one of the two user actions, most likely exactly when
// a cohort is checking in and the proctor presses Start.
func LockScheduleRow(ctx context.Context, q tx.Tx, scheduleID string) (*StartSchedule, error) {
	return lockScheduleRow(ctx, q, scheduleID, " FOR UPDATE")
}

// ShareScheduleRow reads the same projection under a shared lock: code-start
// redemptions against an existing runtime only need the policy to stay put.
func ShareScheduleRow(ctx context.Context, q tx.Tx, scheduleID string) (*StartSchedule, error) {
	return lockScheduleRow(ctx, q, scheduleID, " FOR SHARE")
}

func lockScheduleRow(ctx context.Context, q tx.Tx, scheduleID, lockClause string) (*StartSchedule, error) {
	sel := "SELECT id, exam_id, provider_key, COALESCE(sat_timing_model, ''), COALESCE(ielts_timing_model, ''), COALESCE(sat_start_mode, 'proctor'), published_version_id, status, revision, planned_duration_minutes FROM exam_schedules WHERE id = ?" + lockClause
	var sch StartSchedule
	if err := q.QueryRowContext(ctx, sel, scheduleID).Scan(&sch.ID, &sch.ExamID, &sch.ProviderKey, &sch.SatTimingModel, &sch.IeltsTimingModel, &sch.SatStartMode, &sch.PublishedVersionID, &sch.Status, &sch.Revision, &sch.PlannedDurationMinutes); err != nil {
		if err == sql.ErrNoRows {
			return nil, &apperrors.Error{Code: apperrors.CodeNotFound, Message: "Schedule not found.", HTTPStatus: 404}
		}
		return nil, err
	}
	return &sch, nil
}

// LockScheduleAttemptsInTx acquires cohort attempts before runtime/section
// locks. Room commands update these same rows; reversing this order creates a
// cycle with response saves holding an attempt while reading the runtime.
func LockScheduleAttemptsInTx(ctx context.Context, q tx.Tx, scheduleID string) error {
	const sel = "SELECT id FROM student_attempts WHERE schedule_id = ? ORDER BY id FOR UPDATE"
	rows, err := q.QueryContext(ctx, sel, scheduleID)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return err
		}
	}
	return rows.Err()
}

// lockRuntime loads the runtime row FOR UPDATE (after attempt locks).
func lockRuntime(ctx context.Context, q tx.Tx, scheduleID string) (*RuntimeRow, error) {
	const sel = "SELECT id, schedule_id, exam_id, status, active_section_key, revision, COALESCE(timing_model,'" + TimingModelLegacy + "') FROM exam_session_runtimes WHERE schedule_id = ? FOR UPDATE"
	var r RuntimeRow
	var active sql.NullString
	if err := q.QueryRowContext(ctx, sel, scheduleID).Scan(&r.ID, &r.ScheduleID, &r.ExamID, &r.Status, &active, &r.Revision, &r.TimingModel); err != nil {
		if err == sql.ErrNoRows {
			return nil, &apperrors.Error{Code: apperrors.CodeNotFound, Message: "Runtime not found.", HTTPStatus: 404}
		}
		return nil, err
	}
	if active.Valid {
		v := active.String
		r.ActiveSectionKey = &v
	}
	return &r, nil
}

// Start creates a live runtime with section rows. It is idempotent for a live
// runtime: when the schedule already owns a live/paused runtime the existing id
// is returned; any other existing row (or a raced concurrent INSERT on UNIQUE
// schedule_id) is a stable 409.
//
// Lock order: the schedule row first (LockScheduleRow), then attempts, then the
// runtime row. The plan is derived INSIDE the transaction, by the injected
// planner, from the locked row's published version, and the schedule's live
// transition is a compare-and-set on the exact (status, published_version_id,
// revision) that plan was built from. The row lock already serializes Start
// against schedule edits; the CAS is the belt to that suspender — it fails
// closed if any future writer bypasses the lock.
func (s *Service) Start(ctx context.Context, scheduleID, actorID string, planner StartPlanner) (string, error) {
	if planner == nil {
		return "", fmt.Errorf("runtime.Start: a StartPlanner is required")
	}
	runtimeID := uuid.NewString()
	existingID := ""
	err := s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		sch, err := LockScheduleRow(ctx, q, scheduleID)
		if err != nil {
			return err
		}
		// Code-start sessions have no room-wide Start: each candidate's code
		// redemption opens the runtime for that candidate only.
		if sch.SatStartMode == SatStartModeAccessCode {
			return startModeConflict()
		}
		if err := LockScheduleAttemptsInTx(ctx, q, scheduleID); err != nil {
			return err
		}
		var id, status string
		err = q.QueryRowContext(ctx, "SELECT id, status FROM exam_session_runtimes WHERE schedule_id = ? FOR UPDATE", scheduleID).Scan(&id, &status)
		switch {
		case err == nil:
			if status == StatusLive || status == StatusPaused {
				existingID = id
				return nil
			}
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime already exists for this schedule.", HTTPStatus: 409}
		case err != sql.ErrNoRows:
			return err
		}
		plan, err := s.insertLiveRuntimeTx(ctx, q, sch, runtimeID, planner)
		if err != nil {
			return err
		}
		if len(plan) > 0 {
			if err := SyncV2TimingInTx(ctx, q, scheduleID, runtimeID, plan[0].SectionKey, strptr("running")); err != nil {
				return err
			}
		}
		if err := insertControlEvent(ctx, q, runtimeID, scheduleID, actorID, controlStartAction, nil, nil, nil); err != nil {
			return err
		}
		return s.emitRuntimeChanged(ctx, q, scheduleID, 1, "start_runtime")
	})
	if err != nil {
		return "", err
	}
	// B2: post-commit snapshot invalidation (nil-safe when hook unset).
	s.invalidated(scheduleID)
	if existingID != "" {
		return existingID, nil
	}
	return runtimeID, nil
}

func startModeConflict() error {
	return &apperrors.Error{
		Code: apperrors.CodeConflict, HTTPStatus: 409,
		Message: "This SAT session starts with the exam start code; there is no room-wide Start.",
		Details: map[string]any{"reason": "START_MODE_CONFLICT"},
	}
}

// insertLiveRuntimeTx creates the live runtime, its section rows and the
// schedule's live transition from the locked schedule row. The plan is derived
// inside the caller's transaction by the injected planner, and the schedule
// goes live only as the exact (status, version, revision) the plan was built
// from. It does not touch attempts: the room Start synchronizes every attempt
// afterwards, while a code start activates only its own candidate.
func (s *Service) insertLiveRuntimeTx(ctx context.Context, q tx.Tx, sch *StartSchedule, runtimeID string, planner StartPlanner) ([]PlanEntry, error) {
	// No runtime yet: only a scheduled session may open one. Without this
	// gate a completed or cancelled schedule that reached here was quietly
	// resurrected as live.
	if sch.Status != scheduleStatusScheduled {
		return nil, &apperrors.Error{Code: apperrors.CodeConflict, Message: "Schedule is not scheduled; refresh before starting.", HTTPStatus: 409}
	}
	plan, timingModel, err := planner(ctx, q, *sch)
	if err != nil {
		return nil, err
	}
	if timingModel == "" {
		timingModel = TimingModelLegacy
	}
	var firstKey *string
	var firstSecs int64
	if len(plan) > 0 {
		firstKey = &plan[0].SectionKey
		firstSecs = int64(plan[0].DurationMinutes) * 60
	}
	var providerKey, examType string
	if err := q.QueryRowContext(ctx, "SELECT provider_key, exam_type FROM exam_entities WHERE id = ? FOR UPDATE", sch.ExamID).Scan(&providerKey, &examType); err != nil {
		if err == sql.ErrNoRows {
			return nil, &apperrors.Error{Code: apperrors.CodeNotFound, Message: "Exam not found.", HTTPStatus: 404}
		}
		return nil, err
	}
	providerKey = examdomain.EffectiveProviderKey(providerKey, examType)
	handoffMode := "server_start"
	if IsSatPersonal(timingModel) && s.satHandoffMode == "client_start" {
		handoffMode = "client_start"
	}
	var shared *IELTSSharedSchedule
	if IsIELTSSharedSchedule(timingModel) {
		if providerKey != "ielts" {
			return nil, apperrors.New(apperrors.CodeConflict, "The shared offline timetable is only available for IELTS.")
		}
		var dbNow time.Time
		if err := q.QueryRowContext(ctx, "SELECT UTC_TIMESTAMP(6)").Scan(&dbNow); err != nil {
			return nil, err
		}
		built, err := BuildIELTSSharedSchedule(dbNow.Add(IELTSSharedDeliveryLead()), plan, ResponseSaveGrace)
		if err != nil {
			return nil, err
		}
		shared = &built
	}
	planJSON, _ := json.Marshal(plan)
	const ins = "INSERT INTO exam_session_runtimes (id, schedule_id, exam_id, provider_key, status, plan_snapshot, timing_model, ielts_preparation_seconds, sat_handoff_mode, actual_start_at, actual_end_at, active_section_key, current_section_key, current_section_remaining_seconds, waiting_for_next_section, is_overrun, total_paused_seconds, created_at, updated_at, revision) VALUES (?, ?, ?, ?, 'live', ?, ?, ?, ?, UTC_TIMESTAMP(6), NULL, ?, ?, ?, false, false, 0, UTC_TIMESTAMP(6), UTC_TIMESTAMP(6), 1)"
	if _, err := q.ExecContext(ctx, ins, runtimeID, sch.ID, sch.ExamID, providerKey, string(planJSON), timingModel, ieltsPreparationAllowanceSeconds(), handoffMode, firstKey, firstKey, firstSecs); err != nil {
		if isDupKey(err) {
			return nil, &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime already exists for this schedule.", HTTPStatus: 409}
		}
		return nil, err
	}
	for i, entry := range plan {
		status := SectionLocked
		var availExpr, startExpr string
		args := []any{uuid.NewString(), runtimeID, entry.SectionKey, entry.Label, entry.Order, entry.DurationMinutes, entry.GapAfterMinutes, status}
		if i == 0 && shared != nil {
			// The committed first window: the section is released now and its
			// clock starts at the timetable's start, never at a readiness report.
			status = SectionLive
			availExpr = "UTC_TIMESTAMP(6)"
			startExpr = "?"
		} else if i == 0 {
			status = SectionLive
			availExpr = "UTC_TIMESTAMP(6)"
			startExpr = "UTC_TIMESTAMP(6)"
			if providerKey == "ielts" && !IsIELTSPersonal(timingModel) {
				status = SectionLocked
				startExpr = "NULL"
			}
		} else {
			availExpr = "NULL"
			startExpr = "NULL"
		}
		stmt := "INSERT INTO exam_session_runtime_sections (id, runtime_id, section_key, label, section_order, planned_duration_minutes, gap_after_minutes, status, available_at, actual_start_at, actual_end_at, paused_at, accumulated_paused_seconds, extension_minutes, completion_reason, projected_start_at, projected_end_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, " + availExpr + ", " + startExpr + ", NULL, NULL, 0, 0, NULL, NULL, NULL)"
		args[7] = status
		if startExpr == "?" {
			args = append(args, shared.Windows[0].StartAt)
		}
		if _, err := q.ExecContext(ctx, stmt, args...); err != nil {
			return nil, err
		}
	}
	if shared != nil {
		if err := StoreIELTSSharedScheduleInTx(ctx, q, runtimeID, *shared); err != nil {
			return nil, err
		}
	}
	// The version/revision fence: the schedule goes live only as the exact
	// row the plan was derived from. Zero rows means something changed it
	// underneath us, and the whole Start (runtime, sections, event) rolls
	// back rather than binding a runtime to a version the schedule no longer
	// names.
	const schedLive = "UPDATE exam_schedules SET status = 'live', updated_at = UTC_TIMESTAMP(6), revision = revision + 1 WHERE id = ? AND status = '" + scheduleStatusScheduled + "' AND published_version_id = ? AND revision = ?"
	res, err := q.ExecContext(ctx, schedLive, sch.ID, sch.PublishedVersionID, sch.Revision)
	if err != nil {
		return nil, err
	}
	if n, err := res.RowsAffected(); err != nil {
		return nil, err
	} else if n != 1 {
		return nil, &apperrors.Error{Code: apperrors.CodeConflict, Message: "Schedule changed while starting; refresh before retrying.", HTTPStatus: 409}
	}
	return plan, nil
}

func ieltsPreparationAllowanceSeconds() int {
	const defaultSeconds = 120
	raw := strings.TrimSpace(os.Getenv("IELTS_PREPARATION_ALLOWANCE_SECONDS"))
	if raw == "" {
		return defaultSeconds
	}
	seconds, err := strconv.Atoi(raw)
	if err != nil || seconds < 0 || seconds > 3600 {
		return defaultSeconds
	}
	return seconds
}

// OpenForCodeStartInTx opens the personal runtime for the FIRST code-start
// redemption of a schedule, inside the caller's first-start transaction. The
// caller holds the schedule row FOR UPDATE (sch) and has re-checked that no
// runtime exists. Unlike the room Start it neither locks nor synchronizes
// other attempts: only the redeeming candidate's clock starts, and the rest
// stay pre-exam until they redeem the code themselves. The caller runs
// InvalidateSnapshot after commit.
func (s *Service) OpenForCodeStartInTx(ctx context.Context, q tx.Tx, sch *StartSchedule, planner StartPlanner) (string, error) {
	if planner == nil {
		return "", fmt.Errorf("runtime.OpenForCodeStartInTx: a StartPlanner is required")
	}
	if sch.SatStartMode != SatStartModeAccessCode {
		return "", fmt.Errorf("runtime.OpenForCodeStartInTx: schedule %s is not a code-start session", sch.ID)
	}
	runtimeID := uuid.NewString()
	plan, err := s.insertLiveRuntimeTx(ctx, q, sch, runtimeID, planner)
	if err != nil {
		return "", err
	}
	if len(plan) == 0 {
		return "", &apperrors.Error{Code: apperrors.CodeConflict, Message: "The SAT release has no deliverable sections.", HTTPStatus: 409}
	}
	if err := insertControlEvent(ctx, q, runtimeID, sch.ID, "system:code_start", controlStartAction, nil, nil, strptr("first_code_start")); err != nil {
		return "", err
	}
	if err := s.emitRuntimeChanged(ctx, q, sch.ID, 1, "start_runtime"); err != nil {
		return "", err
	}
	return runtimeID, nil
}

// InvalidateSnapshot is the post-commit snapshot hook for callers that open
// the runtime inside their own transaction.
func (s *Service) InvalidateSnapshot(scheduleID string) {
	s.invalidated(scheduleID)
}

func isDupKey(err error) bool {
	if err == nil {
		return false
	}
	s := strings.ToLower(err.Error())
	return strings.Contains(s, "duplicate") || strings.Contains(s, "1062")
}

// PlanEntry is one authored section used at Start.
type PlanEntry struct {
	SectionKey      string `json:"sectionKey"`
	Label           string `json:"label"`
	Order           int    `json:"order"`
	DurationMinutes int    `json:"durationMinutes"`
	GapAfterMinutes int    `json:"gapAfterMinutes"`
}

// Pause transitions live->paused with control_epoch bump + V2 sync.
func (s *Service) Pause(ctx context.Context, scheduleID string, fence RevisionFence, reason *string, actorID string) error {
	err := s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		if err := LockScheduleAttemptsInTx(ctx, q, scheduleID); err != nil {
			return err
		}
		rt, err := lockRuntime(ctx, q, scheduleID)
		if err != nil {
			return err
		}
		if rt.Status != StatusLive {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime is not live.", HTTPStatus: 409}
		}
		if err := CheckFence(rt.Revision, rt.ActiveSectionKey, fence); err != nil {
			return err
		}
		if rt.ActiveSectionKey == nil || *rt.ActiveSectionKey == "" {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime has no active section.", HTTPStatus: 409}
		}
		active := *rt.ActiveSectionKey
		const setPaused = "UPDATE exam_session_runtimes SET status = 'paused', updated_at = UTC_TIMESTAMP(6), revision = revision + 1 WHERE id = ?"
		if _, err := q.ExecContext(ctx, setPaused, rt.ID); err != nil {
			return err
		}
		pauseRow := true
		if IsIELTSSharedSchedule(rt.TimingModel) {
			var err error
			if pauseRow, err = pauseIELTSSharedInTx(ctx, q, rt); err != nil {
				return err
			}
		}
		const secPaused = "UPDATE exam_session_runtime_sections SET status = 'paused', paused_at = UTC_TIMESTAMP(6) WHERE runtime_id = ? AND section_key = ?"
		if pauseRow {
			if _, err := q.ExecContext(ctx, secPaused, rt.ID, active); err != nil {
				return err
			}
		}
		if IsIELTSPersonal(rt.TimingModel) {
			if _, err := q.ExecContext(ctx, `UPDATE ielts_attempt_section_timelines
				SET paused_at = UTC_TIMESTAMP(6), revision = revision + 1
				WHERE runtime_id = ? AND state IN ('preparing', 'active') AND paused_at IS NULL`, rt.ID); err != nil {
				return err
			}
		}
		if err := SyncSATPauseInTx(ctx, q, scheduleID, ""); err != nil {
			return err
		}
		if err := SyncV2TimingInTx(ctx, q, scheduleID, rt.ID, active, strptr("paused")); err != nil {
			return err
		}
		if err := insertControlEvent(ctx, q, rt.ID, scheduleID, actorID, controlPauseAction, &active, nil, reason); err != nil {
			return err
		}
		return s.emitRuntimeChanged(ctx, q, scheduleID, rt.Revision+1, eventWithReason("pause_runtime", reason))
	})
	if err != nil {
		return err
	}
	// B2: post-commit snapshot invalidation (nil-safe when hook unset).
	s.invalidated(scheduleID)
	return nil
}

// Resume transitions paused->live, accumulating paused seconds + V2 sync.
func (s *Service) Resume(ctx context.Context, scheduleID string, fence RevisionFence, actorID string) error {
	err := s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		if err := LockScheduleAttemptsInTx(ctx, q, scheduleID); err != nil {
			return err
		}
		rt, err := lockRuntime(ctx, q, scheduleID)
		if err != nil {
			return err
		}
		if rt.Status != StatusPaused {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime is not paused.", HTTPStatus: 409}
		}
		if err := CheckFence(rt.Revision, rt.ActiveSectionKey, fence); err != nil {
			return err
		}
		if rt.ActiveSectionKey == nil || *rt.ActiveSectionKey == "" {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime has no active section.", HTTPStatus: 409}
		}
		active := *rt.ActiveSectionKey
		var pausedAny any
		if err := q.QueryRowContext(ctx, "SELECT paused_at FROM exam_session_runtime_sections WHERE runtime_id = ? AND section_key = ? FOR UPDATE", rt.ID, active).Scan(&pausedAny); err != nil {
			return err
		}
		var serverAny any
		if err := q.QueryRowContext(ctx, "SELECT UTC_TIMESTAMP(6)").Scan(&serverAny); err != nil {
			return err
		}
		serverNow, ok := asTime(serverAny)
		if !ok {
			return fmt.Errorf("runtime: invalid UTC_TIMESTAMP(6)")
		}
		pausedSecs := int64(0)
		if pausedAt, ok := asTime(pausedAny); ok {
			if d := serverNow.Sub(pausedAt); d > 0 {
				pausedSecs = int64(d / time.Second)
			}
		}
		rowEffect := sharedRowAccumulate
		if IsIELTSSharedSchedule(rt.TimingModel) {
			var err error
			if pausedSecs, rowEffect, err = resumeIELTSSharedInTx(ctx, q, rt, serverNow); err != nil {
				return err
			}
		}
		const setLive = "UPDATE exam_session_runtimes SET status = 'live', total_paused_seconds = total_paused_seconds + ?, updated_at = UTC_TIMESTAMP(6), revision = revision + 1 WHERE id = ?"
		if _, err := q.ExecContext(ctx, setLive, pausedSecs, rt.ID); err != nil {
			return err
		}
		secLive := "UPDATE exam_session_runtime_sections SET status = 'live', paused_at = NULL, accumulated_paused_seconds = accumulated_paused_seconds + ? WHERE runtime_id = ? AND section_key = ?"
		if rowEffect == sharedRowShiftStart {
			secLive = "UPDATE exam_session_runtime_sections SET status = 'live', paused_at = NULL, actual_start_at = DATE_ADD(actual_start_at, INTERVAL ? SECOND) WHERE runtime_id = ? AND section_key = ?"
		}
		if rowEffect != sharedRowUntouched {
			if _, err := q.ExecContext(ctx, secLive, pausedSecs, rt.ID, active); err != nil {
				return err
			}
		}
		if IsIELTSPersonal(rt.TimingModel) {
			// A candidate pause can overlap a room pause. Keep that candidate's
			// personal clock frozen until both pause owners have resumed; the
			// effective paused interval is applied once by the final resume.
			if _, err := q.ExecContext(ctx, `UPDATE ielts_attempt_section_timelines t
				JOIN student_attempts a ON a.id = t.attempt_id
				SET t.expected_start_at = DATE_ADD(t.expected_start_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, t.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND),
				    t.preparation_deadline_at = DATE_ADD(t.preparation_deadline_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, t.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND),
				    t.started_at = CASE WHEN t.started_at IS NULL THEN NULL ELSE DATE_ADD(t.started_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, t.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND) END,
				    t.deadline_at = CASE WHEN t.deadline_at IS NULL THEN NULL ELSE DATE_ADD(t.deadline_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, t.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND) END,
				    t.accumulated_paused_seconds = t.accumulated_paused_seconds + GREATEST(TIMESTAMPDIFF(SECOND, t.paused_at, UTC_TIMESTAMP(6)), 0),
				    t.paused_at = NULL, t.revision = t.revision + 1
				WHERE t.runtime_id = ? AND t.state IN ('preparing', 'active') AND t.paused_at IS NOT NULL
				  AND COALESCE(a.proctor_status, 'active') <> 'paused' AND JSON_SEARCH(a.recovery_control,'one',t.section_key,NULL,'$.suspended[*].target.sectionKey') IS NULL`, rt.ID); err != nil {
				return err
			}
		}
		if err := SyncSATPauseInTx(ctx, q, scheduleID, ""); err != nil {
			return err
		}
		if err := SyncV2TimingInTx(ctx, q, scheduleID, rt.ID, active, strptr("running")); err != nil {
			return err
		}
		if err := insertControlEvent(ctx, q, rt.ID, scheduleID, actorID, controlResumeAction, &active, nil, nil); err != nil {
			return err
		}
		return s.emitRuntimeChanged(ctx, q, scheduleID, rt.Revision+1, "resume_runtime")
	})
	if err != nil {
		return err
	}
	// B2: post-commit snapshot invalidation (nil-safe when hook unset).
	s.invalidated(scheduleID)
	return nil
}

// Extend adds minutes to the active section + cohort clocks with V2 sync.
func (s *Service) Extend(ctx context.Context, scheduleID string, fence RevisionFence, minutes int64, reason *string) error {
	if minutes <= 0 {
		return &apperrors.Error{Code: apperrors.CodeBadRequest, Message: "Extension minutes must be greater than zero.", HTTPStatus: 400}
	}
	err := s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		if err := LockScheduleAttemptsInTx(ctx, q, scheduleID); err != nil {
			return err
		}
		rt, err := lockRuntime(ctx, q, scheduleID)
		if err != nil {
			return err
		}
		if rt.Status != StatusLive && rt.Status != StatusPaused {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime is not extendable.", HTTPStatus: 409}
		}
		if err := CheckFence(rt.Revision, rt.ActiveSectionKey, fence); err != nil {
			return err
		}
		if rt.ActiveSectionKey == nil || *rt.ActiveSectionKey == "" {
			return &apperrors.Error{Code: apperrors.CodeConflict, Message: "Runtime has no active section.", HTTPStatus: 409}
		}
		active := *rt.ActiveSectionKey
		const extSec = "UPDATE exam_session_runtime_sections SET extension_minutes = extension_minutes + ?, projected_end_at = DATE_ADD(COALESCE(projected_end_at, UTC_TIMESTAMP(6)), INTERVAL ? MINUTE) WHERE runtime_id = ? AND section_key = ?"
		if _, err := q.ExecContext(ctx, extSec, minutes, minutes, rt.ID, active); err != nil {
			return err
		}
		// After the row update: the timetable rewrites projected_* exactly.
		if err := ExtendIELTSSharedInTx(ctx, q, rt.ID, rt.TimingModel, active, minutes); err != nil {
			return err
		}
		const bumpRt = "UPDATE exam_session_runtimes SET current_section_remaining_seconds = current_section_remaining_seconds + (? * 60), updated_at = UTC_TIMESTAMP(6), revision = revision + 1 WHERE id = ?"
		if _, err := q.ExecContext(ctx, bumpRt, minutes, rt.ID); err != nil {
			return err
		}
		if err := extendSATModules(ctx, q, scheduleID, minutes); err != nil {
			return err
		}
		if err := SyncV2TimingInTx(ctx, q, scheduleID, rt.ID, active, nil); err != nil {
			return err
		}
		return s.emitRuntimeChanged(ctx, q, scheduleID, rt.Revision+1, eventWithReason("extend_section", reason))
	})
	if err != nil {
		return err
	}
	// B2: post-commit snapshot invalidation (nil-safe when hook unset).
	s.invalidated(scheduleID)
	return nil
}

// Complete finishes the runtime and every section. Lock order: schedule row
// first — CompleteInTx writes it last, and check-in holds it while waiting for
// the runtime — then attempts, then the runtime row.
func (s *Service) Complete(ctx context.Context, scheduleID, completionReason, actorID string) error {
	if completionReason == "" {
		completionReason = "proctor_complete"
	}
	err := s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		if _, err := LockScheduleRow(ctx, q, scheduleID); err != nil {
			return err
		}
		if err := LockScheduleAttemptsInTx(ctx, q, scheduleID); err != nil {
			return err
		}
		rt, err := lockRuntime(ctx, q, scheduleID)
		if err != nil {
			return err
		}
		// Explicit authorized complete command: close Eva SIM before the
		// terminal no-op. Automatic paths call CompleteInTx directly.
		if err := assessmentforms.CloseEvaTx(ctx, q, scheduleID, actorID); err != nil {
			return err
		}
		if rt.Status == StatusCompleted || rt.Status == StatusCancelled {
			return nil
		}
		if err := CompleteInTx(ctx, q, scheduleID, rt.ID, completionReason); err != nil {
			return err
		}
		if err := InsertControlEvent(ctx, q, rt.ID, scheduleID, actorID, controlCompleteAction, nil, nil, strptr(completionReason)); err != nil {
			return err
		}
		return s.emitRuntimeChanged(ctx, q, scheduleID, rt.Revision+1, completionReason)
	})
	if err != nil {
		return err
	}
	// B2: post-commit snapshot invalidation (nil-safe when hook unset).
	s.invalidated(scheduleID)
	return nil
}

// SyncV2Timing re-projects protocol-2 attempt deadlines from the locked section.
func (s *Service) SyncV2Timing(ctx context.Context, scheduleID, runtimeID, sectionKey string, lifecycle *string) error {
	return s.tx.WithTx(ctx, func(ctx context.Context, q tx.Tx) error {
		return SyncV2TimingInTx(ctx, q, scheduleID, runtimeID, sectionKey, lifecycle)
	})
}

// SyncV2TimingInTx re-projects deadline=actual_start+(planned+extension)*60+paused,
// grace=+30s, only for protocol 2 non-terminal attempts. control_epoch+1 fences
// in-flight V2 writers. lifecycle nil leaves delivery/phase untouched.
func SyncV2TimingInTx(ctx context.Context, q tx.Tx, scheduleID, runtimeID, sectionKey string, lifecycle *string) error {
	return syncV2TimingInTx(ctx, q, scheduleID, runtimeID, sectionKey, "", lifecycle)
}

// SyncV2TimingForAttemptInTx is the single-attempt form of SyncV2TimingInTx,
// for a candidate admitted after Start: the new attempt receives the active
// section's projected deadline without re-fencing anyone else. Check-in used
// the schedule-wide form, so every late arrival bumped control_epoch on every
// other candidate's attempt and their next save was refused as
// CONTROL_EPOCH_STALE (or their unsent drafts were parked as "needs re-check")
// for a clock that had not changed.
func SyncV2TimingForAttemptInTx(ctx context.Context, q tx.Tx, scheduleID, runtimeID, sectionKey, attemptID string, lifecycle *string) error {
	if strings.TrimSpace(attemptID) == "" {
		return fmt.Errorf("runtime.SyncV2TimingForAttemptInTx: attemptID is required")
	}
	return syncV2TimingInTx(ctx, q, scheduleID, runtimeID, sectionKey, attemptID, lifecycle)
}

// syncV2TimingInTx is the shared statement; an empty attemptID means the
// whole schedule.
func syncV2TimingInTx(ctx context.Context, q tx.Tx, scheduleID, runtimeID, sectionKey, attemptID string, lifecycle *string) error {
	// A code-start candidate who has not redeemed the code is pre-exam: room
	// pause/resume may flip their paused/running status, but never marks
	// their exam started.
	const keepPhase = "sa.phase IN ('pre-check', 'post-exam') OR (sa.sat_start_code_required = 1 AND sa.sat_start_code_accepted_at IS NULL)"
	lifecycleAssign := ""
	switch s := strval(lifecycle); s {
	case "paused":
		lifecycleAssign = "delivery_status = CASE WHEN COALESCE(sa.delivery_status, 'running') IN ('submitted', 'terminated', 'locked', 'cancelled') THEN sa.delivery_status ELSE 'paused' END, phase = CASE WHEN " + keepPhase + " THEN sa.phase ELSE 'exam' END,"
	case "running":
		lifecycleAssign = "delivery_status = CASE WHEN COALESCE(sa.proctor_status, 'active') = 'paused' OR COALESCE(sa.delivery_status, 'running') IN ('submitted', 'terminated', 'locked', 'cancelled') THEN sa.delivery_status ELSE 'running' END, phase = CASE WHEN " + keepPhase + " THEN sa.phase ELSE 'exam' END,"
	case "":
		lifecycleAssign = ""
	default:
		lifecycleAssign = ""
	}
	// The attempt-level deadline/grace is the ROOM's section clock. A personal
	// SAT attempt (sat_personal_v1) owns its module and break deadlines, and its
	// runtime's section never advances on the section clock, so projecting the
	// section boundary onto that attempt would freeze its answers once the first
	// section's room clock ran out — long before its own module ends (plan
	// 2026-09-24, full-entry-time). Clear both columns for that model instead;
	// the module/break deadlines in assessment_module_attempts /
	// assessment_attempt_breaks are the only anchors there.
	stmt := "UPDATE student_attempts sa " +
		"JOIN exam_session_runtime_sections rs ON rs.runtime_id = ? AND rs.section_key = ? " +
		"JOIN exam_session_runtimes rt ON rt.id = rs.runtime_id " +
		"SET " + lifecycleAssign +
		" sa.deadline_at = CASE WHEN rt.timing_model IN ('" + TimingModelPersonal + "'," + IELTSPersonalTimingModelsSQL + ") THEN NULL WHEN rs.actual_start_at IS NULL THEN sa.deadline_at ELSE DATE_ADD(rs.actual_start_at, INTERVAL (((rs.planned_duration_minutes + rs.extension_minutes) * 60) + rs.accumulated_paused_seconds) SECOND) END," +
		" sa.closing_grace_until = CASE WHEN rt.timing_model IN ('" + TimingModelPersonal + "'," + IELTSPersonalTimingModelsSQL + ") THEN NULL WHEN rs.actual_start_at IS NULL THEN sa.closing_grace_until ELSE DATE_ADD(DATE_ADD(rs.actual_start_at, INTERVAL (((rs.planned_duration_minutes + rs.extension_minutes) * 60) + rs.accumulated_paused_seconds) SECOND), INTERVAL 30 SECOND) END," +
		" sa.control_epoch = sa.control_epoch + 1," +
		" sa.revision = sa.revision + 1," +
		" sa.updated_at = UTC_TIMESTAMP(6) " +
		"WHERE sa.schedule_id = ? " +
		"AND sa.protocol_version = 2 AND sa.recovery_control IS NULL " +
		"AND sa.submitted_at IS NULL " +
		"AND COALESCE(sa.delivery_status, 'running') NOT IN ('submitted', 'terminated', 'locked', 'cancelled')"
	args := []any{runtimeID, sectionKey, scheduleID}
	if attemptID != "" {
		stmt += " AND sa.id = ?"
		args = append(args, attemptID)
	}
	_, err := q.ExecContext(ctx, stmt, args...)
	return err
}

func (s *Service) emitRuntimeChanged(ctx context.Context, q tx.Tx, scheduleID string, revision int64, event string) error {
	// B4.1: exec-only mode skips wakeup-family INSERTs (live moves to Hub in C).
	if s != nil && s.outboxExecOnly {
		return nil
	}
	payload, _ := json.Marshal(map[string]any{"scheduleId": scheduleID, "event": event})
	return s.outbx.EnqueueInTx(ctx, q, "schedule_runtime", scheduleID, revision, outbox.FamilyRuntimeChanged, payload)
}

// CompleteInTx finishes the runtime, its sections, and the schedule inside the
// caller's transaction. It is the single writer of the completed state — the
// proctor CompleteExam path calls it too, so the two completion owners the
// earlier passes kept in sync by hand cannot drift again.
func CompleteInTx(ctx context.Context, q tx.Tx, scheduleID, runtimeID, completionReason string) error {
	const doneRt = "UPDATE exam_session_runtimes SET status = 'completed', actual_end_at = UTC_TIMESTAMP(6), completion_reason = ?, active_section_key = NULL, current_section_key = NULL, current_section_remaining_seconds = 0, waiting_for_next_section = false, updated_at = UTC_TIMESTAMP(6), revision = revision + 1, " + IELTSSharedScheduleEndedAssign + " WHERE id = ?"
	if _, err := q.ExecContext(ctx, doneRt, completionReason, runtimeID); err != nil {
		return err
	}
	const doneSec = "UPDATE exam_session_runtime_sections SET status = 'completed', actual_end_at = COALESCE(actual_end_at, UTC_TIMESTAMP(6)), completion_reason = COALESCE(completion_reason, ?), paused_at = NULL WHERE runtime_id = ?"
	if _, err := q.ExecContext(ctx, doneSec, completionReason, runtimeID); err != nil {
		return err
	}
	const doneSched = "UPDATE exam_schedules SET status = 'completed', updated_at = UTC_TIMESTAMP(6), revision = revision + 1 WHERE id = ?"
	if _, err := q.ExecContext(ctx, doneSched, scheduleID); err != nil {
		return err
	}
	return nil
}

// InsertControlEvent is the package-level control-event writer shared by the
// runtime command path and the proctor command path.
func InsertControlEvent(ctx context.Context, q tx.Tx, runtimeID, scheduleID, actorID, action string, sectionKey *string, minutes *int64, reason *string) error {
	return insertControlEvent(ctx, q, runtimeID, scheduleID, actorID, action, sectionKey, minutes, reason)
}

func insertControlEvent(ctx context.Context, q tx.Tx, runtimeID, scheduleID, actorID, action string, sectionKey *string, minutes *int64, reason *string) error {
	// Resolve runtime/exam identity in SQL so the control record cannot be
	// detached from the state transition that created it.
	const ins = "INSERT INTO cohort_control_events (id, schedule_id, runtime_id, exam_id, actor_id, action, section_key, minutes, reason, payload, created_at) VALUES (?, ?, (SELECT id FROM exam_session_runtimes WHERE id = ?), (SELECT exam_id FROM exam_schedules WHERE id = ?), ?, ?, ?, ?, ?, NULL, UTC_TIMESTAMP(6))"
	_, err := q.ExecContext(ctx, ins, uuid.NewString(), scheduleID, runtimeID, scheduleID, actorID, action, sectionKey, minutes, reason)
	return err
}

// SyncSATPauseInTx owns the union of room and individual pause. Only effective
// transitions change clocks; overlapping and repeated controls cannot double
// credit time. Callers hold the affected attempt(s) and runtime locks first.
func SyncSATPauseInTx(ctx context.Context, q tx.Tx, scheduleID, attemptID string) error {
	const ordinaryPause = "(r.status = 'paused' OR COALESCE(sa.proctor_status, 'active') = 'paused' OR sa.sat_student_paused_at IS NOT NULL)"
	const effective = "(" + ordinaryPause + " OR JSON_SEARCH(sa.recovery_control, 'one', ma.id, NULL, '$.suspended[*].target.moduleAttemptId') IS NOT NULL)"
	scope := "sa.schedule_id = ?"
	args := []any{scheduleID}
	if attemptID != "" {
		scope += " AND sa.id = ?"
		args = append(args, attemptID)
	}
	modules := "UPDATE assessment_module_attempts ma JOIN student_attempts sa ON sa.id = ma.attempt_id JOIN exam_session_runtimes r ON r.schedule_id = sa.schedule_id JOIN exam_entities e ON e.id = sa.exam_id SET " +
		"ma.accumulated_paused_seconds = ma.accumulated_paused_seconds + CASE WHEN NOT " + effective + " AND ma.paused_at IS NOT NULL AND ma.started_at IS NOT NULL THEN GREATEST(TIMESTAMPDIFF(SECOND, ma.paused_at, UTC_TIMESTAMP(6)), 0) ELSE 0 END, " +
		"ma.auto_start_at = CASE WHEN NOT " + effective + " AND ma.paused_at IS NOT NULL AND ma.state = 'not_started' THEN DATE_ADD(ma.auto_start_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, ma.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND) ELSE ma.auto_start_at END, " +
		"ma.paused_at = CASE WHEN " + effective + " THEN COALESCE(ma.paused_at, UTC_TIMESTAMP(6)) ELSE NULL END, ma.revision = ma.revision + 1 WHERE " + scope +
		" AND e.provider_key = 'sat' AND (ma.state IN ('active', 'review') OR (ma.state = 'not_started' AND ma.auto_start_at IS NOT NULL)) AND (" +
		effective + " AND ma.paused_at IS NULL OR NOT " + effective + " AND ma.paused_at IS NOT NULL)"
	if _, err := q.ExecContext(ctx, modules, args...); err != nil {
		return err
	}
	// A pause that began before a confirmed future start (the break screen was
	// still preparing) moves that start, its offer instant and the deadline
	// together on resume, so the candidate still receives the whole break after
	// the same lead. A pause during the countdown moves only the deadline.
	const pausedBeforeStart = "b.starts_at IS NOT NULL AND b.starts_at > b.paused_at"
	const pauseShift = "INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, b.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND"
	const breakPause = "(" + ordinaryPause + " OR JSON_SEARCH(sa.recovery_control, 'one', b.id, NULL, '$.suspendedBreakIds[*]') IS NOT NULL)"
	breaks := "UPDATE assessment_attempt_breaks b JOIN student_attempts sa ON sa.id = b.attempt_id JOIN exam_session_runtimes r ON r.schedule_id = sa.schedule_id SET " +
		"b.entry_starts_at = CASE WHEN NOT " + breakPause + " AND b.paused_at IS NOT NULL AND (b.starts_at IS NULL OR " + pausedBeforeStart + ") AND b.entry_starts_at IS NOT NULL THEN DATE_ADD(b.entry_starts_at, " + pauseShift + ") ELSE b.entry_starts_at END, " +
		"b.starts_at = CASE WHEN NOT " + breakPause + " AND b.paused_at IS NOT NULL AND " + pausedBeforeStart + " THEN DATE_ADD(b.starts_at, " + pauseShift + ") ELSE b.starts_at END, " +
		"b.accumulated_paused_seconds = b.accumulated_paused_seconds + CASE WHEN NOT " + breakPause + " AND b.paused_at IS NOT NULL THEN GREATEST(TIMESTAMPDIFF(SECOND, b.paused_at, UTC_TIMESTAMP(6)), 0) ELSE 0 END, " +
		"b.deadline_at = CASE WHEN NOT " + breakPause + " AND b.paused_at IS NOT NULL THEN DATE_ADD(b.deadline_at, INTERVAL GREATEST(TIMESTAMPDIFF(MICROSECOND, b.paused_at, UTC_TIMESTAMP(6)), 0) MICROSECOND) ELSE b.deadline_at END, " +
		"b.paused_at = CASE WHEN " + breakPause + " THEN COALESCE(b.paused_at, UTC_TIMESTAMP(6)) ELSE NULL END, b.revision = b.revision + 1 WHERE " + scope +
		" AND b.state IN ('active','armed','pending') AND (" + breakPause + " AND b.paused_at IS NULL OR NOT " + breakPause + " AND b.paused_at IS NOT NULL)"
	if _, err := q.ExecContext(ctx, breaks, args...); err != nil {
		return err
	}
	if err := RealignSATRecoveryBoundariesInTx(ctx, q, scheduleID, attemptID); err != nil {
		return err
	}
	return SyncRecoveryClockInTx(ctx, q, scheduleID, attemptID)
}

// RealignSATRecoveryBoundariesInTx re-derives the deadlines of working SAT
// recovery boundaries from their module clocks, so the boundary stays the one
// timer owner after a pause/resume or extension changes the module clock.
// Callers run it in the transaction that changed the clock; attemptID "" means
// the whole schedule. Only rows whose work deadline actually moved change.
func RealignSATRecoveryBoundariesInTx(ctx context.Context, q tx.Tx, scheduleID, attemptID string) error {
	const workDeadline = "TIMESTAMPADD(SECOND, ma.allocated_seconds + ma.extension_seconds + ma.accumulated_paused_seconds, ma.started_at)"
	stmt := `UPDATE assessment_module_boundaries b
		JOIN assessment_module_attempts ma ON ma.id = b.module_attempt_id AND ma.run_generation = b.run_generation
		JOIN student_attempts sa ON sa.id = ma.attempt_id
		JOIN exam_schedules s ON s.id = sa.schedule_id
		SET b.work_deadline_at = ` + workDeadline + `,
		    b.recovery_deadline_at = TIMESTAMPADD(SECOND, CAST(JSON_EXTRACT(s.sat_delivery_policy, '$.recoverySeconds') AS SIGNED), ` + workDeadline + `),
		    b.next_action_at = ` + workDeadline + `,
		    b.revision = b.revision + 1
		WHERE sa.schedule_id = ?`
	args := []any{scheduleID}
	if scheduleID == "" {
		if attemptID == "" {
			return fmt.Errorf("boundary realignment requires a scope")
		}
		stmt = strings.Replace(stmt, "WHERE sa.schedule_id = ?", "WHERE sa.id = ?", 1)
		args = []any{attemptID}
		attemptID = ""
	}
	if attemptID != "" {
		stmt += " AND sa.id = ?"
		args = append(args, attemptID)
	}
	stmt += ` AND b.phase = 'working' AND s.sat_delivery_policy IS NOT NULL
		  AND ma.state IN ('active', 'review') AND ma.started_at IS NOT NULL
		  AND NOT (b.work_deadline_at <=> ` + workDeadline + `)`
	_, err := q.ExecContext(ctx, stmt, args...)
	return err
}

// ExtendSATModulesInTx extends every active started SAT module attempt of a
// schedule; shared with the proctor ExtendSection path.
func ExtendSATModulesInTx(ctx context.Context, q tx.Tx, scheduleID string, minutes int64) error {
	return extendSATModules(ctx, q, scheduleID, minutes)
}

func extendSATModules(ctx context.Context, q tx.Tx, scheduleID string, minutes int64) error {
	const stmt = "UPDATE assessment_module_attempts ma JOIN student_attempts sa ON sa.id = ma.attempt_id JOIN exam_entities e ON e.id = sa.exam_id SET ma.extension_seconds = ma.extension_seconds + (? * 60), ma.revision = ma.revision + 1 WHERE sa.schedule_id = ? AND e.provider_key = 'sat' AND sa.recovery_control IS NULL AND ma.state = 'active' AND ma.started_at IS NOT NULL"
	if _, err := q.ExecContext(ctx, stmt, minutes, scheduleID); err != nil {
		return err
	}
	// A personal-model break owns its own deadline, so extending the room must
	// move that deadline too — otherwise a proctor extension would not reach the
	// candidate who is on a break when it is granted. Only an already-active break
	// has a deadline to move; a pending/armed offer is armed later at DB time and
	// therefore already includes the extension.
	const breaks = `UPDATE assessment_attempt_breaks b
		JOIN student_attempts sa ON sa.id = b.attempt_id
		SET b.deadline_at = DATE_ADD(b.deadline_at, INTERVAL (? * 60) SECOND),
		    b.revision = b.revision + 1
		WHERE sa.schedule_id = ? AND b.state = 'active' AND b.deadline_at IS NOT NULL`
	if _, err := q.ExecContext(ctx, breaks, minutes, scheduleID); err != nil {
		return err
	}
	return RealignSATRecoveryBoundariesInTx(ctx, q, scheduleID, "")
}

// RearmPersonalStageInTx grants one attempt-owned stage — a module or a
// scheduled break — a fresh entry window on behalf of an authorized proctor.
//
// The automatic path (delivery.armPersonalModuleOfferTx / StartBreak) bounds
// rearming by schedule admission closure and a small retry budget. That bound is
// also what makes a candidate who keeps missing the offer lead, or who loses the
// offer once exam_schedules.end_time has passed, unrecoverable: the room is
// still live but no offer can be armed any more. This is the way back, and it is
// deliberately narrow:
//
//   - only the attempt's own stage row is touched, under FOR UPDATE;
//   - a stage the candidate has already seen (entry_entered_at) is refused: the
//     clock belongs to them from that moment, and resetting it would hand out
//     time they already spent;
//   - a finalized stage (locked / submitted / completed) is refused;
//   - a module with an accepted response is refused, exactly as the automatic
//     rearm refuses it;
//   - allocated / extension / paused seconds are never touched, so the authored
//     window the candidate receives is unchanged.
//
// entry_proctor_rearm_at records the grant: while it is set the arm path does not
// refuse an offer for admission closure, and entry_generation = 0 restarts the
// retry budget. The caller owns the audit row and the roster emit.
func RearmPersonalStageInTx(ctx context.Context, q tx.Tx, attemptID, moduleID, breakID string) error {
	if moduleID != "" {
		return rearmPersonalModuleInTx(ctx, q, attemptID, moduleID)
	}
	return rearmPersonalBreakInTx(ctx, q, attemptID, breakID)
}

func rearmPersonalModuleInTx(ctx context.Context, q tx.Tx, attemptID, moduleID string) error {
	var state, examModuleID string
	var enteredAt sql.NullTime
	if err := q.QueryRowContext(ctx,
		"SELECT state, module_id, entry_entered_at FROM assessment_module_attempts WHERE id = ? AND attempt_id = ? FOR UPDATE",
		moduleID, attemptID).Scan(&state, &examModuleID, &enteredAt); err != nil {
		if err == sql.ErrNoRows {
			return &apperrors.Error{Code: apperrors.CodeNotFound, Message: "SAT module attempt not found for this candidate.", HTTPStatus: 404}
		}
		return err
	}
	if state == "locked" || state == "submitted" {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "This SAT module is finished and cannot be re-armed.", HTTPStatus: 409}
	}
	if enteredAt.Valid {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "The candidate has already entered this SAT module; its clock cannot be reset.", HTTPStatus: 409}
	}
	var hasResponse bool
	if err := q.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM assessment_question_responses WHERE module_attempt_id = ?)
		    OR EXISTS(SELECT 1 FROM attempt_responses_v2 WHERE attempt_id = ? AND module_id = ?)`,
		moduleID, attemptID, examModuleID).Scan(&hasResponse); err != nil {
		return err
	}
	if hasResponse {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "A response was already accepted for this SAT module; the timer cannot be reset.", HTTPStatus: 409}
	}
	res, err := q.ExecContext(ctx, `
		UPDATE assessment_module_attempts
		SET state = 'not_started', started_at = NULL, paused_at = NULL,
		    entry_starts_at = NULL, entry_confirmed_at = NULL, entry_entered_at = NULL,
		    entry_generation = 0, entry_proctor_rearm_at = UTC_TIMESTAMP(6),
		    revision = revision + 1
		WHERE id = ? AND attempt_id = ? AND state IN ('not_started', 'active') AND entry_entered_at IS NULL`,
		moduleID, attemptID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "This SAT module changed while it was being re-armed. Refresh and try again.", HTTPStatus: 409}
	}
	return nil
}

func rearmPersonalBreakInTx(ctx context.Context, q tx.Tx, attemptID, breakID string) error {
	var state string
	var enteredAt sql.NullTime
	if err := q.QueryRowContext(ctx,
		"SELECT state, entry_entered_at FROM assessment_attempt_breaks WHERE id = ? AND attempt_id = ? FOR UPDATE",
		breakID, attemptID).Scan(&state, &enteredAt); err != nil {
		if err == sql.ErrNoRows {
			return &apperrors.Error{Code: apperrors.CodeNotFound, Message: "Scheduled break not found for this candidate.", HTTPStatus: 404}
		}
		return err
	}
	if state == "completed" {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "This scheduled break is finished and cannot be re-armed.", HTTPStatus: 409}
	}
	if enteredAt.Valid {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "The candidate has already entered this scheduled break; its clock cannot be reset.", HTTPStatus: 409}
	}
	res, err := q.ExecContext(ctx, `
		UPDATE assessment_attempt_breaks
		SET state = 'pending', starts_at = NULL, deadline_at = NULL, entered_at = NULL, paused_at = NULL,
		    entry_starts_at = NULL, entry_confirmed_at = NULL, entry_entered_at = NULL,
		    entry_generation = 0, entry_proctor_rearm_at = UTC_TIMESTAMP(6),
		    revision = revision + 1
		WHERE id = ? AND attempt_id = ? AND state <> 'completed' AND entry_entered_at IS NULL`,
		breakID, attemptID)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return &apperrors.Error{Code: apperrors.CodeConflict, Message: "This scheduled break changed while it was being re-armed. Refresh and try again.", HTTPStatus: 409}
	}
	return nil
}

func eventWithReason(event string, reason *string) string {
	if reason == nil || *reason == "" {
		return event
	}
	return event + ":" + *reason
}

func strptr(s string) *string { v := s; return &v }

// asTime coerces driver time representations (time.Time, or TEXT when the DSN
// lacks parseTime) to UTC. It reports false for NULL/unparseable values.
func asTime(v any) (time.Time, bool) {
	switch t := v.(type) {
	case nil:
		return time.Time{}, false
	case time.Time:
		return t.UTC(), true
	case []byte:
		return parseDBTime(string(t))
	case string:
		return parseDBTime(t)
	default:
		return time.Time{}, false
	}
}

func parseDBTime(s string) (time.Time, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02 15:04:05.999999", "2006-01-02 15:04:05", time.RFC3339Nano, time.RFC3339, "2006-01-02T15:04:05.999999"} {
		if t, err := time.ParseInLocation(layout, s, time.UTC); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

func strval(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
