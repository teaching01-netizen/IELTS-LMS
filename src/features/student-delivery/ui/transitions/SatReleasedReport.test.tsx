import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { assessmentDeliveryApi } from "../../api/assessmentDeliveryApi";
import SatReleasedReport from "./SatReleasedReport";

vi.mock("../../api/assessmentDeliveryApi", () => ({
  assessmentDeliveryApi: { satPolicy: vi.fn(), completedSatResult: vi.fn() },
}));

it("waits for scoring, rechecks before opening, and removes the report when hidden", async () => {
  const client = new QueryClient();
  const policy = vi.mocked(assessmentDeliveryApi.satPolicy);
  const result = vi.mocked(assessmentDeliveryApi.completedSatResult);
  const hidden = {
    revision: 1,
    reportVisible: false,
    includeAnswerKeyInPdf: false,
    unlimitedRetakes: false,
    pauseOnLeave: false,
  };
  policy.mockResolvedValue(hidden);
  result.mockResolvedValue({ result: null });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <SatReleasedReport
        scheduleId="room"
        attemptId="finished"
        renderReceipt={(action) => <main>Complete{action}</main>}
      />
    </QueryClientProvider>
  );
  const update = () =>
    act(async () => {
      await client.invalidateQueries();
    });
  await waitFor(() => expect(policy).toHaveBeenCalled());
  expect(result).not.toHaveBeenCalled();
  policy.mockResolvedValue({ ...hidden, revision: 2, reportVisible: true });
  await update();
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith("room", "finished", "finished", expect.anything())
  );
  expect(screen.queryByText("View score report")).toBeNull();
  result.mockResolvedValue({
    result: {
      releaseStatus: "released",
      scorePayload: { classroomRaw: { rawCorrect: 1, total: 2, sections: [] } },
    },
  } as Awaited<ReturnType<typeof assessmentDeliveryApi.completedSatResult>>);
  await update();
  const button = await screen.findByText("View score report");
  result.mockResolvedValueOnce({ result: null });
  fireEvent.click(button);
  await waitFor(() => expect(screen.queryByText("View score report")).toBeNull());
  expect(screen.queryByRole("region", { name: "Score report" })).toBeNull();
  await update();
  fireEvent.click(await screen.findByText("View score report"));
  expect(await screen.findByRole("region", { name: "Score report" })).toBeVisible();
  policy.mockResolvedValue({ ...hidden, revision: 3 });
  await update();
  await waitFor(() => expect(screen.queryByRole("region", { name: "Score report" })).toBeNull());
  expect(screen.queryByText("View score report")).toBeNull();
  unmount();
});
