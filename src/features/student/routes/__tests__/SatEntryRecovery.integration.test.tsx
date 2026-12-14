import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StudentAccessLinkEntryRoute } from "../StudentAccessLinkEntryRoute";
import { saveSatResumeLocator } from "../../../student-delivery/infrastructure/satResumeLocator";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, it, vi } from "vitest";
import { AuthSessionProvider } from "../../../auth/authSession";
import { findSittingAttemptCredential, storeAttemptCredential } from "../../../../services/attemptCredentialAdapter";
import { ensureClientSessionIdForStudentKey } from "../../../../services/studentAttemptRepository";
import { StudentEntryRoute } from "../StudentEntryRoute";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function mountEntry(
  entry: string,
  resumeError?: string,
  expired = false,
  locatorSchedule = "sat-room",
  satExit?: "left" | "completed"
) {
  saveSatResumeLocator({
    scheduleId: locatorSchedule,
    candidateId: "W260260",
    attemptId: locatorSchedule === "sat-room" ? "original-attempt" : "other-attempt",
    accessLinkId: "sat-link",
  });
  const writer = ensureClientSessionIdForStudentKey("sat-room", "student-sat-room-W260260");
  storeAttemptCredential(
    { id: "original-attempt", scheduleId: "sat-room", candidateId: "W260260" },
    {
      attemptToken: "exam-proof",
      expiresAt: expired ? "2001-01-01T00:00:00Z" : "2099-01-01T00:00:00Z",
      credentialPolicy: "sitting_v1",
    }
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const respond = (data: unknown) =>
        new Response(JSON.stringify({ success: true, data }), {
          headers: { "content-type": "application/json" },
        });
      if (url.includes("/auth/session"))
        return new Response(
          JSON.stringify({
            success: false,
            error: {
              code: "UNAUTHORIZED",
              message: "Authentication is required.",
            },
          }),
          { status: 401, headers: { "content-type": "application/json" } }
        );
      if (url.includes("/public/access-links/"))
        return respond({
          id: "sat-link",
          scheduleId: "sat-room",
          providerKey: "sat",
          status: "live",
          accessMode: "open",
          audienceType: "anyone",
          availabilityType: "anytime",
          publishScope: "full",
          enabledSections: null,
        });
      if (url.includes("/auth/student/schedules/"))
        return respond({ id: "sat-room", providerKey: "sat", status: "live" });
      if (url === "/api/v1/sat-answered-pdf/schedules/sat-room/prepare") {
        const expected = resumeError ? `completion.${"ab".repeat(32)}.${writer}` : "exam-proof";
        if (new Headers(init?.headers).get("Authorization") !== `Bearer ${expected}`)
          return new Response("{}", { status: 403 });
        return Response.json({
          downloadUrl: `/api/v1/sat-answered-pdf/downloads/${"a".repeat(32)}`,
          filename: "Exam.pdf", sizeBytes: 123, expiresAt: new Date(Date.now() + 60000).toISOString(),
        });
      }
      if (url.includes("/completion-report")) {
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth !== `Bearer ${"ab".repeat(32)}.${writer}`) return new Response("{}", { status: 403 });
        return url.endsWith("?result=true")
          ? respond({ result: { releaseStatus: "released", scorePayload: {
              classroomRaw: { rawCorrect: 1, total: 2, sections: [] },
            } } })
          : respond({ revision: 1, reportVisible: true });
      }
      if (url.includes("/sat-policy") || url.includes("/completed-attempts")) {
        if (resumeError || new Headers(init?.headers).get("Authorization") !== "Bearer exam-proof")
          return new Response("{}", { status: 403 });
        if (url.includes("/sat-policy")) return respond({ revision: 1, reportVisible: true });
        if (url.endsWith("/completed-attempts?attemptId=original-attempt")) {
          return respond({ result: {
            releaseStatus: "released",
            scorePayload: { classroomRaw: { rawCorrect: 1, total: 2, sections: [] } },
          } });
        }
      }
      if (url.includes("/student/sessions/sat-room?")) {
        const authorization = new Headers(init?.headers).get("Authorization");
        if (resumeError === "completed-before-logout" && authorization === "Bearer exam-proof" &&
          new URL(url, location.origin).searchParams.get("acceptCompletion") === "true") {
          return respond({ completionConfirmed: true });
        }
        if (resumeError && authorization === "Bearer exam-proof")
          return new Response(
            JSON.stringify({
              success: false,
              error: { code: resumeError, message: "Access refused." },
            }),
            { status: 403, headers: { "content-type": "application/json" } }
          );
        const token = resumeError ? "restored-proof" : "exam-proof";
        if (authorization !== `Bearer ${token}`) {
          return new Response("{}", { status: 401 });
        }
        return respond({
          attempt: {
            id: "original-attempt",
            scheduleId: "sat-room",
            candidateId: "W260260",
            studentKey: "student-sat-room-W260260",
            providerKey: "sat",
            phase: "exam",
            deliveryStatus: "running",
            answers: { q1: "B" },
            integrity: {},
            recovery: {},
            createdAt: "2026-11-05T13:38:22Z",
            updatedAt: "2026-11-05T13:46:25Z",
          },
          clientSessionId: writer,
          attemptCredential: {
            attemptToken: token,
            expiresAt: "2099-01-01T00:00:00Z",
            credentialPolicy: "sitting_v1",
          },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    })
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AuthSessionProvider>
        <MemoryRouter initialEntries={[{
          pathname: entry === "link" ? "/join/sat-link" : "/student/sat-room",
          state: satExit ? { satExit } : null,
        }]}>
          <Routes>
            <Route path="/join/:accessLinkId" element={<StudentAccessLinkEntryRoute />} />
            <Route path="/student/:scheduleId" element={<StudentEntryRoute />} />
            <Route
              path="/student/:scheduleId/:studentId"
              element={<div>Original SAT sitting</div>}
            />
          </Routes>
        </MemoryRouter>
      </AuthSessionProvider>
    </QueryClientProvider>
  );
}

it.each(["direct", "link"])(
  "reopens the existing SAT sitting through %s entry after account login expires",
  async (entry) => {
    mountEntry(entry);
    expect(await screen.findByText("Original SAT sitting")).toBeInTheDocument();
  }
);

it.each(["direct", "link"])(
  "shows only the server-confirmed finish page after a pre-fix logout on %s entry",
  async (entry) => {
    mountEntry(entry, "completed-before-logout", false, entry === "direct" ? "other-room" : "sat-room");
    expect(await screen.findByText("Exam complete")).toBeInTheDocument();
    expect(screen.queryByText("Original SAT sitting")).not.toBeInTheDocument();
    expect(findSittingAttemptCredential("sat-room")).toBeNull();
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/student/sessions/"))).toHaveLength(1);
  }
);

it.each(["direct", "link"])(
  "shows access recovery instead of registration through %s entry after revocation",
  async (entry) => {
    mountEntry(entry, "EXAM_ACCESS_REVOKED");
    expect(
      await screen.findByRole("heading", { name: "Exam access needs recovery" })
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Full name")).not.toBeInTheDocument();
    expect(findSittingAttemptCredential("sat-room")).toBeNull();
    storeAttemptCredential(
      { id: "original-attempt", scheduleId: "sat-room", candidateId: "W260260" },
      { attemptToken: "restored-proof", expiresAt: "2099-01-01T00:00:00Z", credentialPolicy: "sitting_v1" }
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry after recovery" }));
    expect(await screen.findByText("Original SAT sitting")).toBeInTheDocument();
  }
);

it.each(["direct", "link"])(
  "offers recovery for a locally expired sitting through %s entry",
  async (entry) => {
    mountEntry(entry, undefined, true);
    expect(await screen.findByRole("heading", { name: "Exam access expired" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Full name")).not.toBeInTheDocument();
  }
);

it("resumes the requested room when the last-used locator belongs to another room", async () => {
  mountEntry("direct", undefined, false, "other-room");
  expect(await screen.findByText("Original SAT sitting")).toBeInTheDocument();
});

async function downloadFromReport() {
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  fireEvent.click(await screen.findByRole("button", { name: "Download exam PDF" }));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
}

it("shows the verified score on an older completed dashboard without resuming delivery", async () => {
  mountEntry("direct", undefined, false, "other-room", "completed");
  fireEvent.click(await screen.findByRole("button", { name: "View score report" }, { timeout: 5000 }));
  expect(await screen.findByRole("region", { name: "Score report" })).toBeVisible();
  await downloadFromReport();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/student/sessions/"))).toBe(false);
});

it("keeps the older dashboard receipt-only if its saved grant expired", async () => {
  mountEntry("direct", undefined, true, "sat-room", "completed");
  await waitFor(() => expect(screen.getByText("Exam complete")).toBeVisible());
  expect(screen.queryByText("View score report")).toBeNull();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/sat-policy"))).toBe(false);
});

it("does not probe a finished SAT sitting after Back to dashboard", async () => {
  mountEntry("direct", "EXAM_ACCESS_REVOKED", false, "sat-room", "completed");
  expect(await screen.findByText("Exam complete")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Resume exam" })).not.toBeInTheDocument();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/student/sessions/"))).toBe(false);
});

it("waits for an explicit resume after leaving the SAT without losing the sitting", async () => {
  mountEntry("direct", undefined, false, "sat-room", "left");
  const resume = await screen.findByRole("button", { name: "Resume exam" });
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/student/sessions/"))).toBe(false);
  fireEvent.click(resume);
  expect(await screen.findByText("Original SAT sitting")).toBeInTheDocument();
});

it("retains the grant when another browser owns the sitting", async () => {
  mountEntry("direct", "LEASE_FENCED");
  expect(await screen.findByText("Another browser owns this exam")).toBeInTheDocument();
  expect(findSittingAttemptCredential("sat-room")?.attemptToken).toBe("exam-proof");
});

it.each([false, true])("recovers only the report after logout with expired grant = %s", async (expired) => {
  localStorage.setItem('practice-entry:v1:["sat-link","W260260","test@example.com"]', "ab".repeat(32));
  mountEntry("direct", "EXAM_ACCESS_REVOKED", expired);
  fireEvent.click(await screen.findByRole("button", { name: "View score report" }, { timeout: 5000 }));
  expect(await screen.findByRole("region", { name: "Score report" })).toBeVisible();
  await downloadFromReport();
  expect(findSittingAttemptCredential("sat-room")).toBeNull();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/student/entry"))).toBe(false);
});

it("does not select between multiple retained student identities", async () => {
  for (const link of ["first", "second"]) {
    localStorage.setItem(`practice-entry:v1:["${link}","W260260","test@example.com"]`, "ab".repeat(32));
  }
  mountEntry("direct", "EXAM_ACCESS_REVOKED");
  expect(await screen.findByText("Exam access needs recovery")).toBeVisible();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/completion-report"))).toBe(false);
});
