import { useState } from "react";
import { CheckCircle2, X } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { SatButton } from "../../../../products/sat/ui/SatPage";
import { wordCountLabel as words } from "@shared/sat/wordVault";
import { assessmentKeys, authoringEffects } from "../../api/authoringQueryEffects";
import { wordVaultApi, type WordVaultVersion } from "../../api/wordVaultApi";
import { WordVaultImportSheet } from "../../import/WordVaultImportSheet";
import { releaseSurfaceClass } from "../release/releaseUi";

/**
 * The Word Vault panel on exam Settings.
 *
 * The import itself lives where authors already edit the draft (the Questions
 * workspace Import menu, beside the exam workbook import). This panel also
 * imports into a published version and handles stale-reference findings.
 */
export function WordVaultSettings({
  examId,
  canEdit,
  onEditExam,
}: {
  examId: string;
  canEdit: boolean;
  onEditExam: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<{
    count: number;
    version?: WordVaultVersion;
    draftUpdated?: boolean;
  } | null>(null);
  const queryClient = useQueryClient();
  const cacheKey = assessmentKeys.wordVault(examId);
  const status = useQuery({
    queryKey: cacheKey,
    queryFn: () => wordVaultApi.status(examId),
    retry: false,
  });
  const data = status.data;
  const publishedVersions = data?.publishedVersions ?? [];
  const canImport = Boolean(data?.draftId || publishedVersions.length);

  return (
    <section
      id="sat-settings-word-vault"
      tabIndex={-1}
      aria-labelledby="sat-word-vault-title"
      className={releaseSurfaceClass + " space-y-3 p-5 sm:p-6"}
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 id="sat-word-vault-title" className="font-semibold">
            The Word Vault
          </h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Vocabulary from the published exam version appears at the end of the student’s
            score-report PDF.
          </p>
          {data ? (
            <p className="mt-2 text-sm text-muted-foreground">
              {data.draftId ? `Draft · ${words(data.draftCount)}. ` : "No editable draft. "}
              Published · {words(data.publishedCount)}.
            </p>
          ) : null}
        </div>
        {canEdit && canImport ? (
          <SatButton variant="secondary" onClick={() => setOpen(true)}>
            Import Vocabulary Excel
          </SatButton>
        ) : null}
        {canEdit && data && !canImport ? (
          <SatButton variant="secondary" onClick={onEditExam}>
            Open an editable draft
          </SatButton>
        ) : null}
      </div>
      {status.isPending ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading vocabulary…
        </p>
      ) : null}
      {status.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-sm text-au-danger-text" role="alert">
            Couldn’t load vocabulary.
          </p>
          <SatButton variant="secondary" onClick={() => void status.refetch()}>
            Retry
          </SatButton>
        </div>
      ) : null}
      {data && data.staleCount > 0 ? (
        <p className="text-sm text-au-warning-text">
          {words(data.staleCount)} refer to changed questions. Import a corrected workbook before
          publishing.
        </p>
      ) : null}
      <div
        role="status"
        className={
          saved === null
            ? "sr-only"
            : "flex items-center justify-between gap-3 rounded-xl bg-au-success-tint px-3.5 py-2.5 text-sm font-medium text-au-success-text"
        }
      >
        <span className="flex min-w-0 items-center gap-2">
          {saved !== null ? (
            <CheckCircle2 size={16} aria-hidden="true" className="shrink-0" />
          ) : null}
          <span>
            {saved === null
              ? ""
              : saved.version
                ? `Version ${saved.version.number} updated.${saved.draftUpdated ? " Your draft now carries the same words." : ""} Students will get the changes on their next PDF download.`
                : saved.count === 0
                  ? "Draft vocabulary removed."
                  : `${words(saved.count)} saved to the draft.`}
          </span>
        </span>
        {saved !== null ? (
          <button
            type="button"
            onClick={() => setSaved(null)}
            aria-label="Dismiss vocabulary notice"
            className="grid size-7 shrink-0 place-items-center rounded-lg text-au-success-text/80 hover:bg-emerald-600/10 hover:text-au-success-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent"
          >
            <X size={14} aria-hidden="true" />
          </button>
        ) : null}
      </div>
      {open ? (
        <WordVaultImportSheet
          open
          examId={examId}
          publishedVersions={publishedVersions}
          hasDraft={Boolean(data?.draftId)}
          onClose={() => setOpen(false)}
          onSaved={(count, version, draftUpdated) => {
            setSaved(
              version
                ? { count, version, ...(draftUpdated ? { draftUpdated: true } : {}) }
                : { count }
            );
            setOpen(false);
            void queryClient.invalidateQueries({ queryKey: cacheKey });
            if (!version || draftUpdated) void authoringEffects.shellChanged(queryClient, examId);
          }}
        />
      ) : null}
    </section>
  );
}
