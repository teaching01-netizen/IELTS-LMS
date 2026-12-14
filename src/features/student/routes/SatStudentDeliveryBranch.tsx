import { useEffect } from 'react';
import { SatStudentSessionRoute } from '../../student-delivery/routes/SatStudentSessionRoute';
import { clearSatResumeLocator, loadSatResumeLocator, saveSatResumeLocator } from '../../student-delivery/api/satResumeLocator';
import { SatWriterLockGate } from '../../student-delivery/api/satDeviceTransferSurfaces';
import { getVerifiedTerminalState } from '../domain/exam-session/terminalState';
import type { StudentAttempt } from '../../../types/studentAttempt';
import type { ExamSessionRuntime } from '../../../types/domain';
import type { SatBootstrapSeed } from '../../student-delivery/api/satBootstrap';

interface SatStudentDeliveryBranchProps {
  scheduleId: string;
  attemptSnapshot: StudentAttempt;
  runtimeSnapshot: ExamSessionRuntime | null;
  liveSocketConnected: boolean;
  satAttemptUpdateToken: number;
  satBootstrapSeed: SatBootstrapSeed | null;
  onExit: (reason?: "completed") => void | Promise<void>;
}

function clearCompletedLocator(scheduleId: string, attemptId: string) {
  const locator = loadSatResumeLocator();
  if (locator?.scheduleId === scheduleId && locator.attemptId === attemptId) {
    clearSatResumeLocator();
  }
}

export function SatStudentDeliveryBranch({
  scheduleId,
  attemptSnapshot,
  runtimeSnapshot,
  liveSocketConnected,
  satAttemptUpdateToken,
  satBootstrapSeed,
  onExit,
}: SatStudentDeliveryBranchProps) {
  useEffect(() => {
    if (!attemptSnapshot.id || !attemptSnapshot.candidateId) return;
    const terminal = getVerifiedTerminalState({ attempt: attemptSnapshot, runtime: runtimeSnapshot });
    if (terminal !== 'not_terminal') {
      clearCompletedLocator(scheduleId, attemptSnapshot.id);
      return;
    }
    const prior = loadSatResumeLocator();
    saveSatResumeLocator({
      scheduleId,
      candidateId: attemptSnapshot.candidateId,
      attemptId: attemptSnapshot.id,
      ...(prior?.scheduleId === scheduleId && prior.candidateId === attemptSnapshot.candidateId && prior.accessLinkId
        ? { accessLinkId: prior.accessLinkId }
        : {}),
    });
  }, [attemptSnapshot, runtimeSnapshot, scheduleId]);

  // One writer tab per browser (Web Locks): another tab of this browser never
  // mounts the exam, its durability engine, or its credential refresh.
  return (
    <SatWriterLockGate scheduleId={scheduleId} attemptId={attemptSnapshot.id}>
      <SatStudentSessionRoute
        scheduleId={scheduleId}
        attemptId={attemptSnapshot.id}
        candidateId={attemptSnapshot.candidateId}
        attemptSnapshot={attemptSnapshot}
        runtimeSnapshot={runtimeSnapshot}
        liveSocketConnected={liveSocketConnected}
        attemptUpdateToken={satAttemptUpdateToken}
        leaseEpoch={attemptSnapshot.leaseEpoch}
        controlEpoch={attemptSnapshot.controlEpoch}
        bootstrapSeed={satBootstrapSeed}
        initialIsLoading={false}
        onExit={(reason) => {
          if (reason === "completed") clearCompletedLocator(scheduleId, attemptSnapshot.id);
          return onExit(reason);
        }}
        allowRoomRetakes
      />
    </SatWriterLockGate>
  );
}
