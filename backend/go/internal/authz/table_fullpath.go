package authz

// Full-path keys for registrations that bypass httpx.WithRoute (no
// CtxRouteTemplate): probes, the release-state .Get, and the chained
// authoring verbs (.Get/.Post/.Patch/.Delete). Resolved by path-match
// (LookupFullPath) when no template annotation is present.
func init() {
	for k, v := range map[string]Policy{
		"GET /api/v1/sat/practice/schedules/{scheduleID}/learning-state":     {Public: true},
		"GET /api/v1/sat/practice/schedules/{scheduleID}/completed-attempts": {Bearer: true, Scope: ScopeAttemptOwner},
		"GET /api/v1/sat/practice/schedules/{scheduleID}/completion-report":  {Bearer: true, Scope: ScopeAttemptOwner},
		"POST /api/v1/sat/practice/schedules/{scheduleID}/attempts":          {Public: true},
		"GET /healthz": {Public: true},
		"GET /readyz":  {Public: true},
		// /metrics has its own bearer/token gate inside metricsHandler
		// (METRICS_PUBLIC or METRICS_TOKEN); the authz layer passes through.
		"GET /metrics": {Public: true},
		// Answered-exam PDFs: same audiences as the answered-exam reads.
		"POST /api/v1/sat-answered-pdf/schedules/{scheduleID}":         {Bearer: true, Scope: ScopeAttemptOwner},
		"POST /api/v1/sat-answered-pdf/attempts/{attemptID}":           {MinRoles: []string{RoleAdmin, RoleAdminObserver, RoleGrader, RoleProctor}},
		"POST /api/v1/sat-answered-pdf/schedules/{scheduleID}/prepare": {Bearer: true, Scope: ScopeAttemptOwner},
		"POST /api/v1/sat-answered-pdf/attempts/{attemptID}/prepare":   {MinRoles: []string{RoleAdmin, RoleAdminObserver, RoleGrader, RoleProctor}},
		// Public at this layer only: the handler requires its browser-bound
		// HttpOnly grant and rechecks the original attempt/staff entitlement.
		"GET /api/v1/sat-answered-pdf/downloads/{exportID}":  {Public: true},
		"HEAD /api/v1/sat-answered-pdf/downloads/{exportID}": {Public: true},
		// release-state GET (admin/observer/builder read).
		"GET /api/v1/assessment-release/exams/{examID}": {MinRoles: readStaff},
		// authoring reads (admin/observer/builder) vs writes
		// (admin/builder). authorValidateHandler gates READ
		// (requireAuthoringExamRead).
		"GET /api/v1/assessment-authoring/exams/{examID}/shell":                                    {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/shell":                                   {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/preview":                                  {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/load-sample":                             {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-word-vault":                           {MinRoles: readStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-word-vault/template":                  {MinRoles: readStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-workbook-template":                    {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/sat-workbook-preview":                    {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/sat-workbook-commit":                     {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-workbook-undo":                        {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/sat-workbook-imports/{importID}/undo":    {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/modules/{moduleID}/questions":                            {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/modules/{moduleID}/questions":                           {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/modules/{moduleID}/questions/batch":                     {MinRoles: writeStaff},
		"PATCH /api/v1/assessment-authoring/modules/{moduleID}/question-order":                     {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exam-questions/{examQuestionID}":                         {MinRoles: readStaff},
		"PATCH /api/v1/assessment-authoring/exam-questions/{examQuestionID}":                       {MinRoles: writeStaff},
		"DELETE /api/v1/assessment-authoring/exam-questions/{examQuestionID}":                      {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/exam-questions/{examQuestionID}/duplicate":              {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/questions/bulk":                                         {MinRoles: writeStaff},
		"PATCH /api/v1/assessment-authoring/question-revisions/{revisionID}":                       {MinRoles: writeStaff},
		"PATCH /api/v1/assessment-authoring/exams/{examID}/sections/{sectionID}/delivery-settings": {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/validate":                                {MinRoles: readStaff},
		// SAT configurable registration/Eva SIM forms (draft-owned config).
		"GET /api/v1/assessment-authoring/exams/{examID}/forms": {MinRoles: readStaff},
		"PUT /api/v1/assessment-authoring/exams/{examID}/forms": {MinRoles: writeStaff},
		// Student Eva state/native submit: attempt bearer, handler binds owner.
		"GET /api/v1/assessment-forms/schedules/{scheduleID}/attempts/{attemptID}/eva-sim":                    {Bearer: true, Scope: ScopeAttemptOwner},
		"GET /api/v1/assessment-forms/schedules/{scheduleID}/attempts/{attemptID}/section-entry/{sectionKey}": {Bearer: true, Scope: ScopeAttemptOwner},
		"PUT /api/v1/assessment-forms/schedules/{scheduleID}/attempts/{attemptID}/eva-sim":                    {Bearer: true, Scope: ScopeAttemptOwner},
		"PUT /api/v1/assessment-forms/schedules/{scheduleID}/attempts/{attemptID}/section-entry/{sectionKey}": {Bearer: true, Scope: ScopeAttemptOwner},
		// Staff form responses: admin, or a proctor for assigned rooms (the
		// handler applies the assignment predicate before paging).
		"GET /api/v1/assessment-forms/responses":                                   {MinRoles: []string{RoleAdmin, RoleProctor}},
		"GET /api/v1/assessment-forms/attempts/{attemptID}/responses/{formKey}":    {MinRoles: []string{RoleAdmin, RoleProctor}},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-classroom-plan":       {MinRoles: readStaff},
		"PUT /api/v1/assessment-authoring/exams/{examID}/sat-classroom-plan":       {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-score-converter":      {MinRoles: readStaff},
		"PUT /api/v1/assessment-authoring/exams/{examID}/sat-score-converter":      {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-pdf-layout":           {MinRoles: readStaff},
		"PUT /api/v1/assessment-authoring/exams/{examID}/sat-pdf-layout":           {MinRoles: writeStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/sat-pdf-assets":          {MinRoles: writeStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-pdf-assets/{assetID}": {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/sat-pdf-layout/preview":  {MinRoles: readStaff},
		"GET /api/v1/assessment-authoring/exams/{examID}/sat-score-report-example": {MinRoles: readStaff},
		// SAT one-action room creation (internal/satrooms): admin/builder write;
		// the receipt lookup is the actor's own operation key.
		"POST /api/v1/sat/exams/{id}/rooms":              {MinRoles: writeStaff},
		"GET /api/v1/sat/room-operations/{operationKey}": {MinRoles: writeStaff},
		"GET /api/v1/sat/exam-config/defaults":           {MinRoles: writeStaff},
		// SAT Desmos outcome beacon (plan 2026-11-04): attempt bearer,
		// handler binds owner. Telemetry-only; never a DB write.
		"POST /api/v1/sat/desmos-outcome": {Bearer: true, Scope: ScopeAttemptOwner},
		// Prompt co-editing (2026-09-13 design). Token issuance is a
		// write-capable authoring read (admin/builder/observer may request;
		// the handler mints a read-mode token for observers). The partial
		// field patch is a write.
		"POST /api/v1/assessment-authoring/exam-questions/{examQuestionID}/coedit-token": {MinRoles: readStaff},
		"POST /api/v1/assessment-authoring/exams/{examID}/coedit-token":                  {MinRoles: readStaff},
		"PATCH /api/v1/assessment-authoring/question-revisions/{revisionID}/fields":      {MinRoles: writeStaff},
		// Private Go endpoints called by the singleton Hocuspocus service.
		// Public at the session layer on purpose: they are authenticated by
		// the HMAC service signature inside the handler (the browser never
		// holds AUTHORING_COEDIT_SERVICE_SECRET).
		"POST /internal/authoring-coedit/load":        {Public: true},
		"POST /internal/authoring-coedit/initialize":  {Public: true},
		"POST /internal/authoring-coedit/store":       {Public: true},
		"POST /internal/authoring-coedit/final-store": {Public: true},
		"POST /internal/authoring-coedit/rebase":      {Public: true},
		"POST /internal/authoring-coedit/recover":     {Public: true},
	} {
		fullPathTable[k] = v
	}
}
