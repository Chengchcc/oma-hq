import { queryOptions } from "@tanstack/react-query";
import { api } from "@/lib/api";

export const nodeKeys = {
  all: ["nodes"] as const,
  list: () => [...nodeKeys.all, "list"] as const,
  detail: (id: string) => [...nodeKeys.all, "detail", id] as const,
};

export function nodesQuery() {
  return queryOptions({
    queryKey: nodeKeys.list(),
    queryFn: () => api.listNodes(),
    refetchInterval: 10_000,
  });
}

export function nodeDetailQuery(id: string) {
  return queryOptions({
    queryKey: nodeKeys.detail(id),
    queryFn: () => api.getNode(id),
    refetchInterval: 10_000,
    enabled: Boolean(id),
  });
}
