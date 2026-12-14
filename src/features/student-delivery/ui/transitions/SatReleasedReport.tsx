import { useState, type ReactNode } from "react";
import { hasBackendStatusCode } from "@services/backendBridge";
import { useQuery } from "@tanstack/react-query";
import { assessmentDeliveryApi } from "../../api/assessmentDeliveryApi";
import { SAT_LIVE_POLICY_POLL_MS } from "../../hooks/useSatLivePolicy";
import { SatEntryButton } from "../entry/SatEntryControls";
import { SatCompleteScreen } from "./SatCompleteScreen";
import { classroomReport } from "./SatScoreReport";

export default function SatReleasedReport({
  scheduleId,
  attemptId,
  completionProof,
  renderReceipt,
}: {
  scheduleId: string;
  attemptId: string;
  completionProof?: string | null;
  renderReceipt: (action?: ReactNode) => ReactNode;
}) {
  const [openedRevision, setOpenedRevision] = useState<number | null>(null);
  const key = ["sat", "completion", scheduleId, attemptId];
  const policy = useQuery({
    queryKey: [...key, "policy"],
    queryFn: ({ signal }) => completionProof
      ? assessmentDeliveryApi.logoutReportPolicy(scheduleId, completionProof, signal)
      : assessmentDeliveryApi.satPolicy(scheduleId, attemptId, signal),
    refetchInterval: ({ state }) =>
      hasBackendStatusCode(state.error, 401) || hasBackendStatusCode(state.error, 403)
        ? false
        : SAT_LIVE_POLICY_POLL_MS,
    retry: false,
    gcTime: 0,
  });
  const visible = policy.isSuccess && policy.data.reportVisible;
  const revision = policy.data?.revision;
  const report = useQuery({
    queryKey: [...key, "report", revision],
    queryFn: ({ signal }) =>
      completionProof ? assessmentDeliveryApi.logoutReport(scheduleId, completionProof, signal) : assessmentDeliveryApi.completedSatResult(scheduleId, attemptId, attemptId, signal),
    enabled: visible,
    // A teacher can enable results before the server finishes scoring.
    refetchInterval: (query) =>
      classroomReport(query.state.data?.result ?? null) ? false : SAT_LIVE_POLICY_POLL_MS,
    retry: false,
    gcTime: 0,
  });

  if (!visible || !report.isSuccess || !classroomReport(report.data.result)) return renderReceipt();
  if (openedRevision === revision) {
    return (
      <SatCompleteScreen
        result={report.data.result}
        onExit={() => setOpenedRevision(null)}
        answerKeysAllowed={policy.data.includeAnswerKeyInPdf}
        answered={{
          key: `student:${scheduleId}:${attemptId}`,
          sections: [],
          preparePdf: (request, signal) => completionProof
            ? assessmentDeliveryApi.logoutReportPdf(scheduleId, completionProof, request, signal)
            : assessmentDeliveryApi.answeredExamPdf(scheduleId, attemptId, request, signal),
        }}
      />
    );
  }
  return renderReceipt(
    <SatEntryButton
      className="mt-6"
      disabled={report.isFetching}
      onClick={async () => {
        const fresh = await report.refetch();
        if (fresh.isSuccess && classroomReport(fresh.data.result))
          setOpenedRevision(revision ?? null);
      }}
    >
      View score report
    </SatEntryButton>
  );
}
