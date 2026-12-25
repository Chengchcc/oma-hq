"use client";

import { useQuery } from "@tanstack/react-query";
import type { UseFormReturn } from "react-hook-form";
import { FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { nodesQuery } from "@/features/nodes/queries";
import { PROJECT_FIELD_LABELS, type ProjectFormValues } from "@/features/projects/editor-model";
import { fieldClass, overlineClass } from "@/lib/form-styles";
import { t } from "@/lib/i18n";

const hintClass = "text-[10px] text-[var(--mute)]";

/** The project form's fields. The small dialog and the editor sheet render the same ones,
 *  so they cannot accept different projects. */
export function ProjectFields({ form }: { form: UseFormReturn<ProjectFormValues> }) {
  const { data: nodesData } = useQuery(nodesQuery());
  const nodes = nodesData?.nodes ?? [];
  const selectedNodeId = form.watch("nodeId") || "local";
  const selectedNodeLabel = (() => {
    if (selectedNodeId === "local") return t("Local Hub (this host)");
    const matched = nodes.find((n) => n.nodeId === selectedNodeId);
    return matched ? `${matched.name} (${matched.status})` : selectedNodeId;
  })();

  return (
    <>
      <FormField
        control={form.control}
        name="name"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{PROJECT_FIELD_LABELS.name} *</FormLabel>
            <FormControl>
              <Input {...field} placeholder="e.g. my-agent-team" className={fieldClass} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="repoUrl"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{PROJECT_FIELD_LABELS.repoUrl}</FormLabel>
            <FormControl>
              <Input
                {...field}
                placeholder="https://github.com/org/repo.git"
                className={fieldClass}
              />
            </FormControl>
            <p className={hintClass}>Git metadata — physical clone lands in a future milestone</p>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="defaultBranch"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{PROJECT_FIELD_LABELS.defaultBranch}</FormLabel>
            <FormControl>
              <Input {...field} placeholder="main" className={fieldClass} />
            </FormControl>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="deliveryMode"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{PROJECT_FIELD_LABELS.deliveryMode}</FormLabel>
            <FormControl>
              <Select
                value={field.value}
                onValueChange={(value: string | null) =>
                  field.onChange(value === "trunk" ? "trunk" : "branch")
                }
              >
                <SelectTrigger className="w-full" aria-label={PROJECT_FIELD_LABELS.deliveryMode}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="branch">Branch (agent/&lt;runId&gt; PR review)</SelectItem>
                  <SelectItem value="trunk">Trunk (direct fast-forward push)</SelectItem>
                </SelectContent>
              </Select>
            </FormControl>
            <p className={hintClass}>
              Branch pushes to agent/&lt;runId&gt; for review; Trunk fast-forwards the default
              branch directly (non-force).
            </p>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="nodeId"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{t(PROJECT_FIELD_LABELS.nodeId)}</FormLabel>
            <FormControl>
              <Select
                value={field.value || "local"}
                onValueChange={(value: string | null) => field.onChange(value ?? "local")}
              >
                <SelectTrigger className="w-full" aria-label={t(PROJECT_FIELD_LABELS.nodeId)}>
                  <SelectValue render={() => selectedNodeLabel} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="local">{t("Local Hub (this host)")}</SelectItem>
                  {nodes
                    .filter((n) => n.nodeId !== "local")
                    .map((n) => (
                      <SelectItem key={n.nodeId} value={n.nodeId}>
                        {n.name} ({n.status})
                      </SelectItem>
                    ))}
                </SelectContent>
              </Select>
            </FormControl>
            <p className={hintClass}>
              {t("Execution node that owns this project's checkout and git worktrees.")}
            </p>
            <FormMessage />
          </FormItem>
        )}
      />

      <FormField
        control={form.control}
        name="localPath"
        render={({ field }) => (
          <FormItem>
            <FormLabel className={overlineClass}>{t(PROJECT_FIELD_LABELS.localPath)}</FormLabel>
            <FormControl>
              <Input {...field} placeholder="/Users/me/code/my-repo" className={fieldClass} />
            </FormControl>
            <p className={hintClass}>
              {t("Optional existing checkout path inside the selected machine's allowed roots.")}
            </p>
            <FormMessage />
          </FormItem>
        )}
      />
    </>
  );
}
