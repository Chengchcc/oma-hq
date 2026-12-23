"use client";

import { Suspense } from "react";
import { EvalWorkspace } from "@/components/evals/EvalWorkspace";

export default function PersonaEvalsPage() {
  return (
    <Suspense>
      <EvalWorkspace mode="dimension" targetKind="agent" />
    </Suspense>
  );
}
