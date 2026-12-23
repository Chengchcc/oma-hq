"use client";

import { Suspense } from "react";
import { EvalWorkspace } from "@/components/evals/EvalWorkspace";

export default function WorkflowEvalsPage() {
  return (
    <Suspense>
      <EvalWorkspace mode="dimension" targetKind="workflow" />
    </Suspense>
  );
}
