"use client";

import { Paperclip } from "lucide-react";
import { ArtifactMarkdownCard } from "@/components/ArtifactMarkdownCard";
import { t } from "@/lib/i18n";

export interface EvalArtifactItem {
  readonly url: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly size: number;
  readonly textPreview?: string;
}

/** Displays produced artifacts (HTML, images, Markdown, JSON, files) inside eval case results
 *  and A/B Diff rows, reusing the app's native `ArtifactMarkdownCard` preview drawer. */
export function ArtifactPreviewStrip({
  artifacts,
  compact = false,
}: {
  artifacts: readonly EvalArtifactItem[] | null | undefined;
  compact?: boolean;
}) {
  if (!artifacts || artifacts.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="inline-flex items-center gap-1 font-mono text-[10px] text-(--primary)">
          <Paperclip className="size-3" />
          {t("{n} artifact(s)", { n: artifacts.length })}
        </span>
        {artifacts.map((art) => (
          <ArtifactMarkdownCard key={art.url} url={art.url} />
        ))}
      </div>
      {!compact &&
        artifacts
          .filter((art) => Boolean(art.textPreview))
          .slice(0, 2)
          .map((art) => (
            <details
              key={`prev:${art.url}`}
              className="rounded-lg border border-(--hairline) bg-(--canvas-soft)/45 px-2.5 py-1.5 text-[11px]"
            >
              <summary className="cursor-pointer font-mono text-[10px] text-(--mute)">
                {t("Preview {name}", { name: art.filename })}
              </summary>
              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-(--ink)">
                {art.textPreview}
              </pre>
            </details>
          ))}
    </div>
  );
}
