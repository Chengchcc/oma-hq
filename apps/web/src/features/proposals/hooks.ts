import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ConversationProposalRow, PendingProposalRow } from "@/lib/api";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { conversationProposalsQuery, pendingProposalsQuery, proposalKeys } from "./queries";

export { proposalKeys } from "./queries";
/** A proposal waiting for a decision, as the inbox lists it. */
export type PendingProposal = PendingProposalRow;
export type ConversationProposal = ConversationProposalRow;

export function usePendingProposals() {
  return useQuery(pendingProposalsQuery());
}

export function useConversationProposals(
  conversationId: string,
  opts?: { refetchInterval?: number | false },
) {
  return useQuery({
    ...conversationProposalsQuery(conversationId),
    ...(opts?.refetchInterval !== undefined ? { refetchInterval: opts.refetchInterval } : {}),
  });
}

/** Adopting APPLIES (ADR 0040): the deployment runs the applier and only then resolves the row,
 *  so one click is one decision across all four proposal kinds. */
export function useAdoptProposal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proposalId: string) => api.resolveProposal(proposalId, "adopted"),
    onSuccess: (data) => {
      void qc.invalidateQueries({ queryKey: proposalKeys.all });
      void qc.invalidateQueries({ queryKey: ["agents"] });
      void qc.invalidateQueries({ queryKey: ["projects"] });
      void qc.invalidateQueries({ queryKey: ["workflow-definitions"] });
      void qc.invalidateQueries({ queryKey: ["skill-packs"] });
      const summary =
        data && typeof data === "object" && "summary" in data && typeof data.summary === "string"
          ? data.summary
          : undefined;
      toast.success(t("Adopted and applied."), summary ? { description: summary } : undefined);
    },
    onError: (err) => {
      toast.error(t("Could not adopt"), {
        description: err instanceof Error ? err.message : t("Unknown error"),
      });
    },
  });
}

export function useDiscardProposal() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (proposalId: string) => api.resolveProposal(proposalId, "discarded"),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: proposalKeys.all });
      toast.success(t("Discarded."));
    },
    onError: (err) => {
      toast.error(t("Could not discard"), {
        description: err instanceof Error ? err.message : t("Unknown error"),
      });
    },
  });
}
