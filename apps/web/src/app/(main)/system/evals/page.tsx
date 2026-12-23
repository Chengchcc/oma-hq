import { redirect } from "next/navigation";

/** Legacy `/system/evals` route permanently redirects to top-level `/evals/*`
 *  while preserving `?suite=`, `?new=1`, `?kind=`, `?ref=`, and `?name=`. */
export default async function LegacySystemEvalsRedirect({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string") qs.set(k, v);
  }
  const kind = typeof params.kind === "string" ? params.kind : undefined;
  const isNew = params.new === "1";
  const target = isNew
    ? "/evals/golden-sets"
    : kind === "skill"
      ? "/evals/skills"
      : kind === "workflow"
        ? "/evals/workflows"
        : kind === "agent"
          ? "/evals/personas"
          : "/evals/golden-sets";
  const query = qs.toString();
  redirect(query ? `${target}?${query}` : target);
}
