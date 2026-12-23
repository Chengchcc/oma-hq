"use client";

import { Suspense } from "react";
import { EvalWorkspace } from "@/components/evals/EvalWorkspace";

export default function EvalsIndexPage() {
  return (
    <Suspense>
      <EvalWorkspace mode="dimension" />
    </Suspense>
  );
}
