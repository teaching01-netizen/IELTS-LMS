import { assessmentDeliveryApi } from "../../student-delivery/api/assessmentDeliveryApi";
import { SAT_RESUME_RECOVERY_COPY, type SatResumeResult } from '../../student-delivery/api/satResume';
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle2, Clock3, RefreshCw } from "lucide-react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useAuthSession } from "../../auth/api/authSession";
import {
  getStudentEntrySchedule,
  isStudentEntryScheduleBlockedError,
} from "../infrastructure/studentEntryGateway";
import { commonSchemas } from "@shared/lib/validateApiResponse";
import { findSittingAttemptCredential, getAttemptCredentialStatus } from "@services/attemptCredentialAdapter";
import { entryQueueDelayMs, parseEntryQueueError } from "../infrastructure/studentEntryGateway";
import { SatErrorSurface, SatLoadingSurface } from "../../student-delivery/api/satStateSurfaces";
import {
  SatEntryButton,
  SatEntryField,
  SatEntryLayout,
  SatEntryNotice,
  SatEntryStatus,
  SatEntrySubmit,
  focusFirstInvalidField,
  satCheckInStep,
} from "../../student-delivery/api/satEntryPortal";
import { resumeSatStudentSession as resumeStudentSession } from "../../student-delivery/api/satResume";
import {
  satCompletionProof,
  loadSatResumeLocator,
  saveSatResumeLocator,
  type SatResumeLocatorV1,
} from "../../student-delivery/api/satResume";
import {
  ensureClientSessionIdForStudentKey,
  restoreClientSessionIdForStudentKey,
  satWriterStudentKey,
} from "@student/application/studentAttemptFacade";
import { ExamCheckInScreen } from "@components/student/preExam/ExamCheckInScreen";
import { PreExamStatusScreen } from "@components/student/preExam/PreExamStatusScreen";
import {
  SatRegistrationGroup,
  useRegistrationAnswers,
  type PublicRegistrationForm,
  type RegistrationSubmission,
} from "@/src/features/assessment-forms/api/assessmentForms";

interface EntryFormData {
  wcode: string;
  email: string;
  studentName: string;
  nickname: string;
  ieltsCourse: string;
  /** Exact registration submission carried through queue retries. */
  registrationForm?: RegistrationSubmission | undefined;
}

const LAST_WCODE_STORAGE_PREFIX = "ielts-student-last-wcode:";
const PROFILE_STORAGE_PREFIX = "ielts-student-profile:";

function normalizeAccessCode(value: string): string {
  const trimmed = value.trim();
  if (/^w\d{6}$/i.test(trimmed)) {
    return trimmed.toUpperCase();
  }
  return trimmed;
}

function buildStudentRoute(scheduleId: string, accessCode: string): string {
  return `/student/${scheduleId}/${encodeURIComponent(accessCode)}`;
}

function validateEmail(email: string): boolean {
  return commonSchemas.email.safeParse(email).success;
}

function loadLastWcode(scheduleId: string): string | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage.getItem(`${LAST_WCODE_STORAGE_PREFIX}${scheduleId}`);
  } catch {
    return null;
  }
}

function storeLastWcode(scheduleId: string, wcode: string): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.localStorage.setItem(`${LAST_WCODE_STORAGE_PREFIX}${scheduleId}`, wcode);
  } catch {
    // Saved form details are optional and must not block entry.
  }
}

function storeCandidateProfile(
  scheduleId: string,
  wcode: string,
  profile: { studentName: string; email: string; nickname: string; ieltsCourse: string }
): void {
  if (typeof window === "undefined") {
    return;
  }

  try {
    window.localStorage.setItem(
      `${PROFILE_STORAGE_PREFIX}${scheduleId}:${wcode}`,
      JSON.stringify(profile)
    );
  } catch {
    // Saved form details are optional and must not block entry.
  }
}

function loadCandidateProfile(
  scheduleId: string,
  wcode: string
): { studentName: string; email: string; nickname: string; ieltsCourse: string } | null {
  if (typeof window === "undefined") {
    return null;
  }

  let raw: string | null;
  try {
    raw = window.localStorage.getItem(`${PROFILE_STORAGE_PREFIX}${scheduleId}:${wcode}`);
  } catch {
    return null;
  }
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as {
      studentName?: unknown;
      email?: unknown;
      nickname?: unknown;
      ieltsCourse?: unknown;
    };
    const studentName = typeof parsed.studentName === "string" ? parsed.studentName.trim() : "";
    const email = typeof parsed.email === "string" ? parsed.email.trim() : "";
    const nickname = typeof parsed.nickname === "string" ? parsed.nickname.trim() : "";
    const ieltsCourse = typeof parsed.ieltsCourse === "string" ? parsed.ieltsCourse.trim() : "";

    if (!studentName || !email || !nickname || !ieltsCourse) {
      return null;
    }

    return { studentName, email, nickname, ieltsCourse };
  } catch {
    return null;
  }
}

const QUEUE_POLL_FLOOR_MS = 1000;

interface QueuePollFailure {
  message: string;
  attempts: number;
}

function queueEtaSeconds(retryAfterMs: number): number {
  const floored = Math.max(QUEUE_POLL_FLOOR_MS, retryAfterMs);
  return Math.max(1, Math.round(floored / 1000));
}

type ScheduleAvailability =
  | {
      state: "ready";
      providerKey: "ielts" | "sat" | "act";
      registrationForm?: PublicRegistrationForm | null;
    }
  | {
      state: "unavailable";
      title: string;
      description: string;
      providerKey?: "ielts" | "sat" | "act";
    }
  | { state: "unknown" };

type ResumeState =
  | Extract<SatResumeResult, { kind: "recovery-required" }>
  | { kind: "idle" | "checking" | "not-resumable" }
  | { kind: "resumable"; route: string }
  | { kind: "offline"; reason: "network" | "server_error" };

function scheduleStatusCopy(status: string): { title: string; description: string } {
  switch (status) {
    case "completed":
      return {
        title: "This exam has ended",
        description:
          "Entry for this schedule has closed. Ask your teacher if you still need access.",
      };
    case "cancelled":
      return {
        title: "This exam was cancelled",
        description: "Ask your teacher for a current check-in link.",
      };
    case "paused":
      return {
        title: "Entry is temporarily paused",
        description:
          "Your teacher can reopen entry for this schedule. You don\u2019t need a new URL.",
      };
    default:
      return {
        title: "This exam isn\u2019t open yet",
        description: "Come back when your teacher opens entry for this schedule.",
      };
  }
}

function scheduleBlockedCopy(): { title: string; description: string } {
  return {
    title: "This check-in link isn\u2019t available",
    description: "Ask your teacher for a current check-in link.",
  };
}

function isScheduleBlockedError(error: unknown): boolean {
  return isStudentEntryScheduleBlockedError(error);
}

async function loadScheduleAvailability(scheduleId: string): Promise<ScheduleAvailability> {
  try {
    const schedule = await getStudentEntrySchedule(scheduleId);
    // Registration is allowed before the proctor starts the runtime. The Go
    // registration transaction accepts both scheduled and live schedules;
    // only terminal/closed schedule states should hide the check-in form.
    if (schedule.status === "completed" || schedule.status === "cancelled") {
      return {
        state: "unavailable",
        providerKey: schedule.providerKey,
        ...scheduleStatusCopy(schedule.status),
      };
    }
    return {
      state: "ready",
      providerKey: schedule.providerKey,
      registrationForm: schedule.registrationForm ?? null,
    };
  } catch (error) {
    if (isScheduleBlockedError(error)) {
      return { state: "unavailable", ...scheduleBlockedCopy() };
    }
    return { state: "unknown" };
  }
}

const SatReleasedReport = React.lazy(() => import("../../student-delivery/ui/transitions/SatReleasedReport"));

export function StudentEntryRoute() {
  const { scheduleId } = useParams();
  const { satExit, completedAttemptId } = useLocation().state ?? {};
  if (satExit === "completed") {
    const renderReceipt = (action?: React.ReactNode) => (
      <SatEntryStatus
        icon={<CheckCircle2 size={24} aria-hidden="true" />}
        title="Exam complete"
        description="Your SAT exam is complete. You can close this tab."
      >
        {action}
      </SatEntryStatus>
    );
    // Older dashboard entries saved only satExit. Never guess between sittings
    // or substitute a different attempt when the exit already identifies one.
    const attemptId = completedAttemptId ?? (scheduleId && findSittingAttemptCredential(scheduleId)?.attemptId);
    if (!scheduleId) return renderReceipt();
    const proof = !attemptId ? satCompletionProof(scheduleId) : null;
    if (!proof && (!attemptId || !getAttemptCredentialStatus(scheduleId, attemptId))) {
      return renderReceipt();
    }
    return (
      <React.Suspense fallback={renderReceipt()}>
        <SatReleasedReport key={attemptId} scheduleId={scheduleId} attemptId={attemptId ?? ""} completionProof={proof} renderReceipt={renderReceipt} />
      </React.Suspense>
    );
  }
  return <StudentCheckIn returnedToCheckIn={satExit === "left"} />;
}

function StudentCheckIn({ returnedToCheckIn }: { returnedToCheckIn: boolean }) {
  const { scheduleId } = useParams<{ scheduleId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { studentEntry, status: authStatus, session, refresh } = useAuthSession();
  const [resumeLocator, setResumeLocator] = useState<SatResumeLocatorV1 | null>(() =>
    loadSatResumeLocator()
  );

  // S3-C8/M1: direct entry branches by provider. A SAT schedule requires
  // only code + name + email (nickname/IELTS course are hidden and omitted
  // from the payload). Detection prefers the fetched schedule provider and
  // falls back to an explicit ?provider=sat override.
  const providerOverride = searchParams.get("provider") === "sat" ? "sat" : null;
  const [scheduleAvailability, setScheduleAvailability] = useState<ScheduleAvailability>({
    state: "unknown",
  });
  const [scheduleAvailabilityLoading, setScheduleAvailabilityLoading] = useState(
    Boolean(scheduleId)
  );
  const [resumeState, setResumeState] = useState<ResumeState>({ kind: "idle" });
  const [resumeRetry, setResumeRetry] = useState(0);
  const resumePromiseRef = useRef<{
    key: string;
    promise: ReturnType<typeof resumeStudentSession>;
  } | null>(null);

  useEffect(() => {
    setResumeLocator(loadSatResumeLocator());
    if (!scheduleId) {
      setScheduleAvailabilityLoading(false);
      return;
    }
    let cancelled = false;
    setScheduleAvailabilityLoading(true);
    void (async () => {
      const availability = await loadScheduleAvailability(scheduleId);
      if (!cancelled) {
        setScheduleAvailability(availability);
        setScheduleAvailabilityLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [scheduleId]);

  const isSatSchedule =
    (scheduleAvailability.state === "ready" || scheduleAvailability.state === "unavailable") &&
    scheduleAvailability.providerKey === "sat";
  const locatorSuggestsSat = Boolean(resumeLocator && resumeLocator.scheduleId === scheduleId);
  const isSat =
    providerOverride === "sat" ||
    isSatSchedule ||
    (scheduleAvailability.state === "unknown" && locatorSuggestsSat);
  const isActSchedule =
    (scheduleAvailability.state === "ready" || scheduleAvailability.state === "unavailable") &&
    scheduleAvailability.providerKey === "act";
  const isIeltsSchedule =
    (scheduleAvailability.state === "ready" || scheduleAvailability.state === "unavailable") &&
    scheduleAvailability.providerKey === "ielts";
  const entryExamBadge = isActSchedule ? "ACT" : "IELTS";
  const courseLabel = isActSchedule ? "ACT Course" : "IELTS Course";
  const availabilityGate =
    scheduleAvailability.state === "unavailable" ? scheduleAvailability : null;

  useEffect(() => {
    if (!scheduleId) {
      setResumeState({ kind: "idle" });
      return;
    }
    if (scheduleAvailabilityLoading) {
      return;
    }
    if (isSat && returnedToCheckIn) {
      setResumeState({ kind: "not-resumable" });
      return;
    }
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      setResumeState({ kind: "offline", reason: "network" });
      return;
    }
    if (authStatus === "loading") return;
    const hintedAttemptId = resumeLocator?.scheduleId === scheduleId ? resumeLocator.attemptId : undefined;
    const hasExamGrant = isSat && Boolean(findSittingAttemptCredential(scheduleId, undefined, hintedAttemptId));
    const storedGrant = hintedAttemptId ? getAttemptCredentialStatus(scheduleId, hintedAttemptId) : null;
    const controller = new AbortController();
    const checkLoggedOutSubmission = (fallback: ResumeState) => {
      const proof = isSat && authStatus === "unauthenticated" && satCompletionProof(scheduleId);
      if (!proof) {
        setResumeState(fallback);
        return;
      }
      setResumeState({ kind: "checking" });
      void assessmentDeliveryApi.logoutReportPolicy(scheduleId, proof, controller.signal).then(
        () => {
          if (!controller.signal.aborted) navigate(`/student/${encodeURIComponent(scheduleId)}`, {
            replace: true, state: { satExit: "completed" },
          });
        },
        () => { if (!controller.signal.aborted) setResumeState(fallback); }
      );
      return () => controller.abort();
    };
    if (isSat && storedGrant?.credentialPolicy === 'sitting_v1' && storedGrant.expiresAtMs <= Date.now()) {
      return checkLoggedOutSubmission({ kind: 'recovery-required', reason: 'expired' });
    }
    if (authStatus === "unavailable" && !hasExamGrant) {
      // The session check failed transiently: the student may still be
      // resumable. Show the reconnect surface, never "not resumable".
      setResumeState({ kind: "offline", reason: "server_error" });
      return;
    }
    if (!hasExamGrant && (authStatus !== "authenticated" || session?.user.role !== "student")) {
      return checkLoggedOutSubmission({ kind: "not-resumable" });
    }

    const key = `${scheduleId}:${resumeRetry}`;
    const existing = resumePromiseRef.current;
    const promise =
      existing?.key === key
        ? existing.promise
        : resumeStudentSession({ scheduleId, locator: resumeLocator });
    if (!existing || existing.key !== key) resumePromiseRef.current = { key, promise };
    let active = true;
    setResumeState({ kind: "checking" });
    void promise.then((result) => {
      if (!active) return;
      if (result.kind === "completion-confirmed") {
        navigate(`/student/${encodeURIComponent(scheduleId)}`, { replace: true, state: { satExit: "completed" } });
        return;
      }
      if (result.kind === "resumed") {
        setResumeState({ kind: "resumable", route: result.route });
        if (isSat && !result.terminal) {
          saveSatResumeLocator({
            scheduleId,
            candidateId: result.attempt.candidateId,
            attemptId: result.attempt.id,
            ...(resumeLocator?.accessLinkId && resumeLocator.scheduleId === scheduleId
              ? { accessLinkId: resumeLocator.accessLinkId }
              : {}),
          });
        }
        navigate(result.route, { replace: true });
        return;
      }
      if (result.kind === "transient-error") {
        setResumeState({ kind: "offline", reason: result.reason });
        return;
      }
      if (result.kind === "recovery-required") {
        if (result.reason === "ownership") setResumeState(result);
        else checkLoggedOutSubmission(result);
        return;
      }
      setResumeState({ kind: "not-resumable" });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    authStatus,
    isSat,
    navigate,
    resumeLocator,
    resumeRetry,
    returnedToCheckIn,
    scheduleAvailabilityLoading,
    scheduleId,
    session?.user.role,
  ]);

  useEffect(() => {
    if (!scheduleId) return;
    const retryWhenOnline = () => {
      if (!navigator.onLine) return;
      void refresh().finally(() => {
        resumePromiseRef.current = null;
        setResumeLocator(loadSatResumeLocator());
        setResumeRetry((value) => value + 1);
      });
    };
    window.addEventListener("online", retryWhenOnline);
    return () => window.removeEventListener("online", retryWhenOnline);
  }, [scheduleId, refresh]);

  const retryResume = () => {
    if (scheduleId) {
      setResumeLocator(loadSatResumeLocator());
      setResumePromiseRefForRetry();
      void refresh().finally(() => setResumeRetry((value) => value + 1));
    }
  };

  function setResumePromiseRefForRetry() {
    resumePromiseRef.current = null;
  }

  const initialWcode = useMemo(() => {
    if (!scheduleId) {
      return "";
    }

    const queryWcode = searchParams.get("wcode");
    if (queryWcode) {
      return normalizeAccessCode(queryWcode);
    }

    const locator = loadSatResumeLocator();
    if (locator?.scheduleId === scheduleId) return normalizeAccessCode(locator.candidateId);

    const stored = loadLastWcode(scheduleId);
    return stored ? normalizeAccessCode(stored) : "";
  }, [scheduleId, searchParams]);

  const [formData, setFormData] = useState<EntryFormData>(() => ({
    wcode: initialWcode,
    email:
      scheduleId && initialWcode
        ? (loadCandidateProfile(scheduleId, initialWcode)?.email ?? "")
        : "",
    studentName:
      scheduleId && initialWcode
        ? (loadCandidateProfile(scheduleId, initialWcode)?.studentName ?? "")
        : "",
    nickname:
      scheduleId && initialWcode
        ? (loadCandidateProfile(scheduleId, initialWcode)?.nickname ?? "")
        : "",
    ieltsCourse:
      scheduleId && initialWcode
        ? (loadCandidateProfile(scheduleId, initialWcode)?.ieltsCourse ?? "")
        : "",
  }));
  const [errors, setErrors] = useState<Partial<Record<keyof EntryFormData, string>>>({});
  const registration = useRegistrationAnswers(
    isSat && scheduleAvailability.state === "ready"
      ? (scheduleAvailability.registrationForm ?? null)
      : null
  );
  const reloadRegistrationForm = useCallback(async () => {
    if (!scheduleId) return null;
    return (await getStudentEntrySchedule(scheduleId)).registrationForm ?? null;
  }, [scheduleId]);
  const handleRegistrationError = registration.handleError;
  const [isLoading, setIsLoading] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [queuedAdmission, setQueuedAdmission] = useState(false);
  const [queuedPayload, setQueuedPayload] = useState<EntryFormData | null>(null);
  const [queueRetryAfterMs, setQueueRetryAfterMs] = useState(QUEUE_POLL_FLOOR_MS);
  const submittingRef = useRef(false);
  const [queuePollFailure, setQueuePollFailure] = useState<QueuePollFailure | null>(null);
  const pollAttemptsRef = useRef(0);

  const mountSnapshotRef = useRef({
    initialWcode,
    scheduleId,
  });
  useEffect(() => {
    // Skip reset while the mounted schedule/wcode still matches the initial
    // form. Any in-place schedule/wcode change resets the retry payload and
    // queue state. Snapshot comparison keeps this correct under StrictMode
    // double-effect invocation.
    const snapshot = mountSnapshotRef.current;
    if (scheduleId === snapshot.scheduleId && initialWcode === snapshot.initialWcode) {
      return;
    }
    const profile =
      scheduleId && initialWcode ? loadCandidateProfile(scheduleId, initialWcode) : null;

    setFormData({
      wcode: initialWcode,
      email: profile?.email ?? "",
      studentName: profile?.studentName ?? "",
      nickname: profile?.nickname ?? "",
      ieltsCourse: profile?.ieltsCourse ?? "",
    });
    setErrors({});
    setSubmitError(null);
    setQueuedAdmission(false);
    setQueuedPayload(null);
    setQueueRetryAfterMs(QUEUE_POLL_FLOOR_MS);
    setQueuePollFailure(null);
    pollAttemptsRef.current = 0;
    mountSnapshotRef.current = { initialWcode, scheduleId };
  }, [initialWcode, scheduleId]);

  const handleInputChange = (field: keyof EntryFormData, value: string) => {
    setFormData((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => ({ ...prev, [field]: "" }));
  };

  // Every provider validates an email when the student leaves the field, not
  // mid-typing: a half-typed address is not a mistake yet.
  const handleEmailBlur = () => {
    const email = formData.email.trim();
    if (email && !validateEmail(email)) {
      setErrors((prev) => ({ ...prev, email: "Enter a valid email address" }));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    const normalizedWcode = normalizeAccessCode(formData.wcode);
    const normalizedEmail = formData.email.trim();
    const normalizedName = formData.studentName.trim();
    const normalizedNickname = formData.nickname.trim();
    const normalizedIeltsCourse = formData.ieltsCourse.trim();

    const newErrors: Partial<Record<keyof EntryFormData, string>> = {};

    if (!normalizedWcode) {
      newErrors.wcode = isSat ? "Student ID/WCODE is required" : "WCode is required";
    }

    if (!normalizedEmail || !validateEmail(normalizedEmail)) {
      newErrors.email = "Email is required and must be valid";
    }

    if (!normalizedName) {
      newErrors.studentName = "Name is required";
    }

    if (!isSat) {
      if (!normalizedNickname) {
        newErrors.nickname = "Nickname is required";
      } else if (normalizedNickname.length > 50) {
        newErrors.nickname = "Nickname must be 50 characters or less";
      }

      if (!normalizedIeltsCourse) {
        newErrors.ieltsCourse = `${courseLabel} is required`;
      }
    }

    const prepared = isSat ? registration.prepare() : { valid: true };
    if (Object.keys(newErrors).length > 0 || !prepared.valid) {
      setErrors(newErrors);
      // One focus move to the first invalid control: the error is read as the
      // field's description instead of firing five alerts at once.
      focusFirstInvalidField(e.currentTarget as HTMLFormElement);
      return;
    }
    const registrationForm = prepared.submission;

    if (!scheduleId) {
      setSubmitError("Invalid schedule id");
      return;
    }

    if (isLoading || submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setIsLoading(true);
    setSubmitError(null);
    setQueuedAdmission(false);
    setQueuedPayload(null);
    setQueueRetryAfterMs(QUEUE_POLL_FLOOR_MS);
    setQueuePollFailure(null);

    try {
      const clientSessionId = isSat
        ? ensureClientSessionIdForStudentKey(
            scheduleId,
            satWriterStudentKey(scheduleId, normalizedWcode)
          )
        : undefined;
      const result = await studentEntry({
        scheduleId,
        wcode: normalizedWcode,
        email: normalizedEmail,
        studentName: normalizedName,
        ...(clientSessionId ? { clientSessionId } : {}),
        ...(registrationForm ? { registrationForm } : {}),
        ...(isSat ? {} : { nickname: normalizedNickname, ieltsCourse: normalizedIeltsCourse }),
      });

      if (!("user" in result)) {
        const payload = {
          wcode: normalizedWcode,
          email: normalizedEmail,
          studentName: normalizedName,
          nickname: normalizedNickname,
          ieltsCourse: normalizedIeltsCourse,
          registrationForm,
        };
        pollAttemptsRef.current = 0;
        setQueuedAdmission(true);
        setQueuedPayload(payload);
        setQueueRetryAfterMs(entryQueueDelayMs(Math.ceil(result.pollAfterMs / 1000)));
        return;
      }

      setQueuedAdmission(false);
      setQueuedPayload(null);
      storeLastWcode(scheduleId, normalizedWcode);
      storeCandidateProfile(scheduleId, normalizedWcode, {
        studentName: normalizedName,
        email: normalizedEmail,
        nickname: normalizedNickname,
        ieltsCourse: normalizedIeltsCourse,
      });
      const admittedScheduleId = result.scheduleId || scheduleId;
      const admittedCode = result.studentCode || normalizedWcode;
      if (isSat) {
        saveSatResumeLocator({
          scheduleId: admittedScheduleId,
          candidateId: admittedCode,
          ...(result.attemptId ? { attemptId: result.attemptId } : {}),
        });
        if (result.clientSessionId) {
          restoreClientSessionIdForStudentKey(
            admittedScheduleId,
            satWriterStudentKey(admittedScheduleId, admittedCode),
            result.clientSessionId
          );
        }
      }
      navigate(buildStudentRoute(admittedScheduleId, admittedCode));
    } catch (error) {
      // Plan C3/D3: ENTRY_GATE 429s are bounded retry, not a server-owned
      // queue. Keep the submitted payload in memory and retry at the
      // server's Retry-After (jittered, never tight). Anything else surfaces.
      const queue = parseEntryQueueError(error);
      if (queue.queued) {
        const payload = {
          wcode: normalizedWcode,
          email: normalizedEmail,
          studentName: normalizedName,
          nickname: normalizedNickname,
          ieltsCourse: normalizedIeltsCourse,
          registrationForm,
        };
        pollAttemptsRef.current = 0;
        setQueuedAdmission(true);
        setQueuedPayload(payload);
        setQueueRetryAfterMs(entryQueueDelayMs(queue.retryAfterSecs));
        setSubmitError(null);
      } else if (isSat && (await registration.handleError(error, reloadRegistrationForm))) {
        setSubmitError(null);
        const form = (e.target as HTMLElement | null)?.closest("form");
        if (form) focusFirstInvalidField(form);
      } else {
        setSubmitError(
          error instanceof Error ? error.message : "Check-in failed. Please try again."
        );
      }
    } finally {
      submittingRef.current = false;
      setIsLoading(false);
    }
  };

  const handleRetryQueue = () => {
    if (isLoading || !scheduleId || !queuedPayload) {
      return;
    }
    setSubmitError(null);
    setQueuePollFailure(null);
    setQueuedAdmission(true);
    setQueueRetryAfterMs(QUEUE_POLL_FLOOR_MS);
  };

  const handleLeaveQueue = () => {
    pollAttemptsRef.current = 0;
    setQueuedAdmission(false);
    setQueuedPayload(null);
    setQueueRetryAfterMs(QUEUE_POLL_FLOOR_MS);
    setQueuePollFailure(null);
    setSubmitError(null);
  };

  useEffect(() => {
    if (!scheduleId || !queuedAdmission || !queuedPayload || queuePollFailure) {
      return;
    }

    let cancelled = false;
    const pollAfterMs = Math.max(QUEUE_POLL_FLOOR_MS, queueRetryAfterMs);
    const timer = window.setTimeout(async () => {
      pollAttemptsRef.current += 1;
      try {
        const clientSessionId = isSat
          ? ensureClientSessionIdForStudentKey(
              scheduleId,
              satWriterStudentKey(scheduleId, queuedPayload.wcode)
            )
          : undefined;
        const result = await studentEntry({
          scheduleId,
          wcode: queuedPayload.wcode,
          email: queuedPayload.email,
          studentName: queuedPayload.studentName,
          ...(clientSessionId ? { clientSessionId } : {}),
          ...(queuedPayload.registrationForm
            ? { registrationForm: queuedPayload.registrationForm }
            : {}),
          ...(isSat
            ? {}
            : { nickname: queuedPayload.nickname, ieltsCourse: queuedPayload.ieltsCourse }),
        });
        if (cancelled) {
          return;
        }
        if (!("user" in result)) {
          setQueuedAdmission(true);
          setQueueRetryAfterMs(entryQueueDelayMs(Math.ceil(result.pollAfterMs / 1000)));
          return;
        }

        setQueuedAdmission(false);
        setQueuedPayload(null);
        setQueuePollFailure(null);
        storeLastWcode(scheduleId, queuedPayload.wcode);
        storeCandidateProfile(scheduleId, queuedPayload.wcode, {
          studentName: queuedPayload.studentName,
          email: queuedPayload.email,
          nickname: queuedPayload.nickname,
          ieltsCourse: queuedPayload.ieltsCourse,
        });
        const admittedScheduleId = result.scheduleId || scheduleId;
        const admittedCode = result.studentCode || queuedPayload.wcode;
        if (isSat) {
          saveSatResumeLocator({
            scheduleId: admittedScheduleId,
            candidateId: admittedCode,
            ...(result.attemptId ? { attemptId: result.attemptId } : {}),
          });
          if (result.clientSessionId) {
            restoreClientSessionIdForStudentKey(
              admittedScheduleId,
              satWriterStudentKey(admittedScheduleId, admittedCode),
              result.clientSessionId
            );
          }
        }
        navigate(buildStudentRoute(admittedScheduleId, admittedCode));
      } catch (error) {
        if (!cancelled) {
          const queue = parseEntryQueueError(error);
          if (queue.queued) {
            setQueuedAdmission(true);
            setQueueRetryAfterMs(entryQueueDelayMs(queue.retryAfterSecs));
            setQueuePollFailure(null);
            setSubmitError(null);
            return;
          }
          if (isSat && (await handleRegistrationError(error, reloadRegistrationForm))) {
            // The queued answers no longer match the form: return to the
            // card for review instead of retrying a stale submission.
            setQueuedAdmission(false);
            setQueuedPayload(null);
            setQueuePollFailure(null);
            setSubmitError(null);
            return;
          }
          const message =
            error instanceof Error ? error.message : "Admission retry failed. Please retry.";
          // A non-rate-limit poll failure must not dead-lock the form. Clear
          // the blocking retry state but keep the last submitted payload so
          // Retry can resume and Leave can discard it.
          setQueuedAdmission(false);
          setQueuePollFailure({ message, attempts: pollAttemptsRef.current });
          setSubmitError(message);
        }
      }
    }, pollAfterMs);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    handleRegistrationError,
    isSat,
    navigate,
    queuePollFailure,
    queueRetryAfterMs,
    queuedAdmission,
    queuedPayload,
    reloadRegistrationForm,
    scheduleId,
    studentEntry,
  ]);

  if (
    (isSat && scheduleAvailabilityLoading) ||
    authStatus === "loading" ||
    resumeState.kind === "checking" ||
    (authStatus === "authenticated" &&
      session?.user.role === "student" &&
      resumeState.kind === "idle")
  ) {
    if (!isSat && (isIeltsSchedule || isActSchedule)) {
      return (
        <PreExamStatusScreen
          examBadge={entryExamBadge}
          busy
          title="Preparing your check-in"
          description="Checking this device for an existing exam session."
        />
      );
    }
    return (
      <SatLoadingSurface
        label={isSat ? "Reconnecting to your SAT…" : "Reconnecting to your exam…"}
      />
    );
  }

  if (
    isSat && returnedToCheckIn && scheduleId &&
    (locatorSuggestsSat || findSittingAttemptCredential(scheduleId))
  ) {
    return (
      <SatEntryStatus
        icon={<RefreshCw size={24} aria-hidden="true" />}
        title="Exam Check-in"
        description="You can return to your existing SAT attempt. Your exam timer may still be running."
      >
        <SatEntryButton className="mt-6" onClick={() => navigate(`/student/${scheduleId}`, { replace: true })}>
          Resume exam
        </SatEntryButton>
      </SatEntryStatus>
    );
  }

  if (resumeState.kind === "recovery-required") {
    return <SatErrorSurface {...SAT_RESUME_RECOVERY_COPY[resumeState.reason]}
      actionLabel="Retry after recovery" onAction={retryResume} />;
  }

  if (resumeState.kind === "offline") {
    const description =
      resumeState.reason === "server_error"
        ? "The exam service is temporarily unavailable. Your saved responses are still on this device. Try again shortly."
        : "Check your connection. Your saved responses are still on this device, and you can retry when you’re back online.";
    if (!isSat && (isIeltsSchedule || isActSchedule)) {
      return (
        <PreExamStatusScreen
          examBadge={entryExamBadge}
          title="We couldn’t reconnect to your exam"
          description={description}
          actionLabel="Retry"
          onAction={retryResume}
        />
      );
    }
    return (
      <SatErrorSurface
        title={isSat ? "We couldn’t reconnect to your SAT" : "We couldn’t reconnect to your exam"}
        description={description}
        actionLabel="Retry"
        onAction={retryResume}
      />
    );
  }

  if (availabilityGate && !queuedAdmission && !queuePollFailure) {
    if (isSat) {
      return (
        <SatEntryStatus
          icon={<Clock3 size={24} aria-hidden="true" />}
          title={availabilityGate.title}
          description={availabilityGate.description}
        />
      );
    }
    if (isIeltsSchedule || isActSchedule) {
      return (
        <PreExamStatusScreen
          examBadge={entryExamBadge}
          title={availabilityGate.title}
          description={availabilityGate.description}
        />
      );
    }
    return (
      <SatEntryStatus
        icon={<Clock3 size={24} aria-hidden="true" />}
        title={availabilityGate.title}
        description={availabilityGate.description}
      />
    );
  }

  if (isSat) {
    const locked = isLoading || Boolean(queuedAdmission);
    return (
      <SatEntryLayout
        title="Exam Check-in"
        checkInStep={satCheckInStep({
          code: true,
          examDetails: (registration.form?.fields.length ?? 0) > 0,
        })}
      >
        {submitError ? <SatEntryNotice tone="error">{submitError}</SatEntryNotice> : null}

        {queuedAdmission ? (
          <SatEntryNotice
            tone="info"
            icon={<RefreshCw size={18} className="motion-safe:animate-spin" />}
            title={`High traffic; retrying in ${queueEtaSeconds(queueRetryAfterMs)} seconds.`}
            actions={
              <SatEntryButton variant="link" onClick={handleLeaveQueue}>
                Leave and edit
              </SatEntryButton>
            }
          >
            We&apos;ll retry automatically. You can leave and try again later.
          </SatEntryNotice>
        ) : null}

        {queuePollFailure ? (
          <SatEntryNotice
            tone="warning"
            title={`Retry failed after ${queuePollFailure.attempts} ${
              queuePollFailure.attempts === 1 ? "attempt" : "attempts"
            }`}
            actions={
              <>
                <SatEntryButton onClick={handleRetryQueue} disabled={isLoading}>
                  Retry
                </SatEntryButton>
                <SatEntryButton variant="secondary" onClick={handleLeaveQueue}>
                  Leave and edit
                </SatEntryButton>
              </>
            }
          >
            {queuePollFailure.message} Your details are still here — retry to try again or leave to
            edit the form.
          </SatEntryNotice>
        ) : null}

        <form onSubmit={handleSubmit} noValidate className="space-y-5">
          <SatEntryField
            id="wcode"
            label="Student ID/WCODE"
            code
            value={formData.wcode}
            onChange={(value) => handleInputChange("wcode", value)}
            error={errors.wcode}
            autoComplete="off"
            disabled={locked}
          />
          <SatEntryField
            id="studentName"
            label="Full name"
            value={formData.studentName}
            onChange={(value) => handleInputChange("studentName", value)}
            error={errors.studentName}
            placeholder="Your full name"
            autoComplete="name"
            disabled={locked}
          />
          <SatEntryField
            id="email"
            label="Email"
            type="email"
            value={formData.email}
            onChange={(value) => handleInputChange("email", value)}
            onBlur={handleEmailBlur}
            error={errors.email}
            placeholder="you@example.com"
            autoComplete="email"
            disabled={locked}
          />
          <SatRegistrationGroup
            registration={registration}
            idPrefix="entry-registration"
            disabled={locked}
          />
          <SatEntrySubmit disabled={locked} busy={isLoading || Boolean(queuedAdmission)}>
            {queuedAdmission ? "Waiting for admission…" : isLoading ? "Checking in…" : "Continue"}
          </SatEntrySubmit>
        </form>
      </SatEntryLayout>
    );
  }

  return (
    <ExamCheckInScreen
      examBadge={entryExamBadge}
      values={formData}
      errors={errors}
      onChange={handleInputChange}
      onSubmit={handleSubmit}
      onEmailBlur={handleEmailBlur}
      isLoading={isLoading}
      queue={{
        active: queuedAdmission,
        etaSeconds: queueEtaSeconds(queueRetryAfterMs),
        failure: queuePollFailure,
      }}
      onRetryQueue={handleRetryQueue}
      onLeaveQueue={handleLeaveQueue}
      submitError={submitError}
      courseLabel={courseLabel}
    />
  );
}
