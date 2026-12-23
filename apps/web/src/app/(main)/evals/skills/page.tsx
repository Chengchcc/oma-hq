"use client";

import { Suspense } from "react";
import { EvalWorkspace } from "@/components/evals/EvalWorkspace";

export default function SkillEvalsPage() {
  return (
    <Suspense>
      <EvalWorkspace mode="dimension" targetKind="skill" />
    </Suspense>
  );
}
