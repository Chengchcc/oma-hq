"use client";

import { Suspense } from "react";
import { EvalWorkspace } from "@/components/evals/EvalWorkspace";

export default function GoldenSetsPage() {
  return (
    <Suspense>
      <EvalWorkspace mode="golden-sets" />
    </Suspense>
  );
}
