"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowUp,
  AtSign,
  CornerDownLeft,
  ImagePlus,
  Slash,
  Sparkles,
  Square,
} from "lucide-react";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ACCEPTED_IMAGE_TYPES,
  extractClipboardImages,
  type ImageAttachment,
  readImageToAttachment,
} from "@/components/composer-media";
import {
  applyReferenceInsertion,
  filterReferences,
  loadComposerReferences,
  REFERENCE_KINDS,
  type ReferenceItem,
  type ReferenceKind,
} from "@/components/composer-references";
import { type AgentDefaultModel, resolveComposerVisionState } from "@/components/composer-vision";
import { ConversationDensityContext } from "@/components/conversation-density";
import { type ChatModelOverride, ModelPicker } from "@/components/ModelPicker";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useConversationInputs } from "@/features/conversations/hooks";
import { conversationKeys } from "@/features/conversations/query-keys";
import { useHarnessList, useModelList } from "@/features/models/hooks";
import { api } from "@/lib/api";
import { t } from "@/lib/i18n";
import { type SkillCommand, slashCommands } from "@/lib/slash-commands";
import { cn } from "@/lib/utils";
import { ComposerInputQueue } from "./ComposerInputQueue";
import { ComposerRefPreview } from "./ComposerRefPreview";

/** Composer metrics: the design prototype's well — auto height 52–180px, radius 13. */
const COMPOSER_MIN_H = 52;
const COMPOSER_MAX_H = 180;

const REF_KIND_LABELS: Record<ReferenceKind, string> = {
  artifact: "Ref kind: artifact",
  requirement: "Ref kind: requirement",
  workflow: "Ref kind: workflow",
  wiki: "Ref kind: wiki",
  project: "Ref kind: project",
  chat: "Ref kind: chat",
  agent: "Ref kind: agent",
  skill: "Ref kind: skill",
};

/** One row of the `/` picker: a client command, or a skill the agent can load. */
interface PickerItem {
  command: string;
  description: string;
  argsHint?: string;
  skill: boolean;
}

/** A domain skill highlighted directly in the composer so users immediately see
 *  which slash command creates or edits the resource in view. */
export interface RecommendedSkill {
  /** Canonical slash command, e.g. "/member_manage". */
  command: string;
  /** Short description shown beside the chip. */
  description?: string;
  /** False when the active PA does not have this skill pack installed and ready. */
  available?: boolean;
  /** Optional target context line prepended below the command when auto-attached on send. */
  contextLine?: string;
}

interface ComposerProps {
  /** Empty string when a lazy session has not been created on the backend yet. */
  conversationId?: string;
  onSend: (
    message: string,
    model?: ChatModelOverride,
    attachments?: readonly { type: "image"; mediaType: string; base64: string }[],
  ) => void;
  onSlashCommand: (input: string) => void;
  disabled?: boolean;
  placeholder?: string;
  /** A run is live: the send button becomes the red-dot Stop. */
  isBusy?: boolean;
  onStop?: () => void;
  /** Skills offered in the `/` picker after the commands; completing one only names it. */
  skills?: readonly SkillCommand[];
  /** Primary domain skill pinned by default in the composer header strip. */
  recommendedSkill?: RecommendedSkill;
  /** Show clickable skill slash-command chips directly in the composer by default. */
  showSkillChips?: boolean;
  /** A draft put into the input while it is empty, for the person to edit and send. */
  draft?: string;
  /** Conversation agent's default harness/model, used to detect text-only models when attaching images. */
  agentDefaultModel?: AgentDefaultModel | null;
  /** Backend-persisted model override for this conversation (null = agent default). */
  conversationModelOverride?: ChatModelOverride | null;
}
export function Composer({
  conversationId = "",
  onSend,
  onSlashCommand,
  disabled,
  placeholder = t("Ask anything… Enter to send"),
  isBusy,
  onStop,
  skills,
  recommendedSkill,
  showSkillChips = false,
  draft,
  agentDefaultModel,
  conversationModelOverride,
}: ComposerProps) {
  const qc = useQueryClient();
  const isPersistedConversation = conversationId !== "";
  const modelStorageKey = `oma.chat.model:${conversationId || "draft"}`;
  // For persisted conversations, the backend `conversation.model_override` row
  // is the single source of truth so model switches survive reloads AND apply
  // to worker-result wakeups / cross-surface turns. Draft composers (before
  // conversation creation) fall back to localStorage.
  const [model, setModel] = useState<ChatModelOverride | null>(null);
  useEffect(() => {
    if (isPersistedConversation) {
      setModel(conversationModelOverride ?? null);
      return;
    }
    try {
      const raw = localStorage.getItem(modelStorageKey);
      setModel(raw ? (JSON.parse(raw) as ChatModelOverride) : null);
    } catch {
      setModel(null);
    }
  }, [isPersistedConversation, conversationModelOverride, modelStorageKey]);
  const pickModel = useCallback(
    (m: ChatModelOverride | null) => {
      const prev = model;
      setModel(m);
      if (isPersistedConversation) {
        void api
          .updateConversation(conversationId, { modelOverride: m })
          .then(() => {
            void qc.invalidateQueries({ queryKey: conversationKeys.detail(conversationId) });
          })
          .catch(() => {
            setModel(prev);
            toast.error(t("Failed to switch model"));
          });
        return;
      }
      try {
        if (m) localStorage.setItem(modelStorageKey, JSON.stringify(m));
        else localStorage.removeItem(modelStorageKey);
      } catch {
        /* storage unavailable — selection stays per-mount */
      }
    },
    [model, isPersistedConversation, conversationId, qc, modelStorageKey],
  );
  const [value, setValue] = useState("");
  const [showSlash, setShowSlash] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const recCommand = recommendedSkill?.command;
  const recAvailable = recommendedSkill?.available;
  const [pinSkill, setPinSkill] = useState<boolean>(
    () => recCommand !== undefined && recAvailable !== false,
  );
  useEffect(() => {
    setPinSkill(recCommand !== undefined && recAvailable !== false);
  }, [recCommand, recAvailable]);
  // @ / toolbar reference picker: cites artifacts:// URLs plus wiki, workflows,
  // projects, requirements, and recent conversations. Loaded fresh on open.
  const [showRefPicker, setShowRefPicker] = useState(false);
  const [refViaAt, setRefViaAt] = useState(false);
  const [refIndex, setRefIndex] = useState(0);
  const [refItems, setRefItems] = useState<ReferenceItem[]>([]);
  const [refLoading, setRefLoading] = useState(false);
  const [refQuery, setRefQuery] = useState("");
  const [refKind, setRefKind] = useState<ReferenceKind | "all">("all");
  const refSearchInputRef = useRef<HTMLInputElement>(null);

  const refreshReferences = useCallback(() => {
    setRefLoading(true);
    void loadComposerReferences(conversationId)
      .then((items) => setRefItems(items))
      .finally(() => setRefLoading(false));
  }, [conversationId]);

  const availableRefKinds = useMemo(() => {
    const present = new Set(refItems.map((item) => item.kind));
    return REFERENCE_KINDS.filter((k) => present.has(k));
  }, [refItems]);

  const filteredRefs = useMemo(
    () => filterReferences(refItems, refQuery, refKind),
    [refItems, refQuery, refKind],
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [attachments, setAttachments] = useState<readonly ImageAttachment[]>([]);
  const { data: harnessData } = useHarnessList();
  const { data: modelCatalog } = useModelList();
  const visionState = useMemo(
    () =>
      resolveComposerVisionState({
        override: model,
        agentDefault: agentDefaultModel,
        harnesses: harnessData?.harnesses ?? [],
        providers: modelCatalog?.providers ?? [],
      }),
    [model, agentDefaultModel, harnessData?.harnesses, modelCatalog?.providers],
  );

  // Pending input queue: backend branch_input_queue for this conversation.
  // Polls only while something is waiting; mutations refetch immediately.
  const inputsQuery = useConversationInputs(conversationId);
  const invalidateQueue = useCallback(() => {
    qc.invalidateQueries({ queryKey: conversationKeys.inputs(conversationId) });
  }, [qc, conversationId]);
  const steerMut = useMutation({
    mutationFn: (inputId: string) => api.steerConversationInput(conversationId, inputId),
    onSuccess: invalidateQueue,
    onError: () => toast.error("Failed to send now — the run may have ended"),
  });
  const editMut = useMutation({
    mutationFn: (args: { inputId: string; text: string }) =>
      api.updateConversationInput(conversationId, args.inputId, args.text),
    onSuccess: invalidateQueue,
    onError: () => toast.error("Edit failed — this input was already processed"),
  });
  const cancelMut = useMutation({
    mutationFn: (inputId: string) => api.cancelConversationInput(conversationId, inputId),
    onSuccess: invalidateQueue,
    onError: () => toast.error("Cancel failed"),
  });

  const filteredSlash = useMemo(() => {
    const q = value.trim().toLowerCase();
    // Commands run here; a skill is only named in the message.
    const skillItems: PickerItem[] = (skills ?? []).map((skill) => ({
      command: skill.command,
      description: skill.description,
      skill: true,
    }));
    const cmdItems: PickerItem[] =
      conversationId !== ""
        ? slashCommands.map((c) => ({
            command: c.command,
            description: c.description,
            argsHint: c.argsHint,
            skill: false,
          }))
        : [];
    // In form/ask contexts (recommendedSkill or showSkillChips), surface skills first.
    const items =
      recommendedSkill || showSkillChips
        ? [...skillItems, ...cmdItems]
        : [...cmdItems, ...skillItems];
    if (!q.startsWith("/")) return items;
    return items.filter((item) => item.command.startsWith(q));
  }, [value, skills, conversationId, recommendedSkill, showSkillChips]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional - must reset when filter narrows options
  useEffect(() => {
    setSlashIndex(0);
  }, [showSlash]);
  const readImageFile = useCallback((file: File) => {
    void readImageToAttachment(file).then((res) => {
      if (!res.ok) {
        if (res.reason === "too_large") {
          toast.error(t("Image exceeds the 10 MB limit"));
        } else if (res.reason === "decode_failed") {
          toast.error(t("Failed to decode image"));
        } else {
          toast.error(t("Only PNG, JPEG, GIF, and WebP images are supported"));
        }
        return;
      }
      setAttachments((prev) => [...prev, res.attachment]);
    });
  }, []);

  const handleFileChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      for (const file of Array.from(e.target.files ?? [])) {
        readImageFile(file);
      }
      // Reset so picking the same file again still fires onChange.
      e.target.value = "";
    },
    [readImageFile],
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent<HTMLElement>) => {
      const { files, inlineImages } = extractClipboardImages(e.clipboardData);
      if (files.length === 0 && inlineImages.length === 0) return;
      // Prevent stray image filenames or URLs from being pasted into the textarea.
      e.preventDefault();
      for (const file of files) readImageFile(file);
      if (inlineImages.length > 0) {
        setAttachments((prev) => [...prev, ...inlineImages]);
      }
    },
    [readImageFile],
  );

  const handleDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragging(false);
      for (const file of Array.from(e.dataTransfer.files)) readImageFile(file);
    },
    [readImageFile],
  );

  const autoGrow = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = `${COMPOSER_MIN_H}px`;
    el.style.height = `${Math.min(el.scrollHeight, COMPOSER_MAX_H)}px`;
  }, []);

  // An offered draft goes in only while the input is empty: it never replaces what the person
  // typed. The same text is offered once; a caller offers again by changing it.
  const [offeredDraft, setOfferedDraft] = useState<string | undefined>(undefined);
  useEffect(() => {
    if (draft === undefined || draft === offeredDraft) return;
    if (value !== "") return;
    setOfferedDraft(draft);
    setValue(draft);
    autoGrow();
  }, [draft, offeredDraft, value, autoGrow]);

  // (resolveAddressedTo removed with client-side routing — server derives targets)

  const handleInput = useCallback(
    (e: React.ChangeEvent<HTMLTextAreaElement>) => {
      const text = e.target.value;
      setValue(text);
      autoGrow();
      // Slash command popover: only while the input is a single token starting with "/"
      // (no spaces yet). Once args begin, the popover closes so typing continues freely.
      setShowSlash(text.startsWith("/") && !/\s/.test(text.trim()));
      // Reference picker: an unfinished "@query" token right before the cursor.
      const cursor = e.target.selectionStart ?? text.length;
      const beforeCursor = text.slice(0, cursor);
      const atMatch = /(?:^|\s)@([^@\s]*)$/.exec(beforeCursor);
      if (atMatch) {
        if (!showRefPicker) refreshReferences();
        setShowRefPicker(true);
        setRefViaAt(true);
        setRefQuery(atMatch[1] ?? "");
        setRefIndex(0);
      } else if (refViaAt) {
        setShowRefPicker(false);
        setRefViaAt(false);
      }
    },
    [autoGrow, showRefPicker, refViaAt, refreshReferences],
  );

  const openRefPickerFromToolbar = useCallback(() => {
    setShowSlash(false);
    setShowRefPicker((prev) => {
      const next = !prev;
      if (next) {
        setRefViaAt(false);
        setRefQuery("");
        setRefKind("all");
        setRefIndex(0);
        refreshReferences();
        setTimeout(() => refSearchInputRef.current?.focus(), 0);
      }
      return next;
    });
  }, [refreshReferences]);

  const insertReference = useCallback(
    (item: ReferenceItem) => {
      const el = textareaRef.current;
      const cursor = el?.selectionStart ?? value.length;
      const { nextText, nextCursor } = applyReferenceInsertion(value, cursor, item.value, refViaAt);
      setValue(nextText);
      setShowRefPicker(false);
      setRefViaAt(false);
      setTimeout(() => {
        const target = textareaRef.current;
        if (!target) return;
        target.focus();
        target.setSelectionRange(nextCursor, nextCursor);
        autoGrow();
      }, 0);
    },
    [value, refViaAt, autoGrow],
  );

  const handleSend = useCallback(() => {
    const trimmed = value.trim();
    if ((!trimmed && attachments.length === 0) || disabled) return;
    // Slash command: route to onSlashCommand instead of sending as a message.
    if (trimmed.startsWith("/") && attachments.length === 0) {
      onSlashCommand(trimmed);
      setValue("");
      setShowSlash(false);
      if (textareaRef.current) {
        textareaRef.current.style.height = `${COMPOSER_MIN_H}px`;
        textareaRef.current.focus();
      }
      return;
    }
    const outgoing =
      pinSkill && recommendedSkill && recommendedSkill.available !== false
        ? [recommendedSkill.command, recommendedSkill.contextLine, trimmed]
            .filter((part): part is string => Boolean(part && part.trim() !== ""))
            .join("\n")
        : trimmed;
    onSend(outgoing, model ?? undefined, attachments);
    setValue("");
    setAttachments([]);
    // Give the backend a beat to persist the queued input, then show it.
    if (conversationId !== "") {
      setTimeout(() => void inputsQuery.refetch(), 400);
    }
    if (textareaRef.current) {
      textareaRef.current.style.height = `${COMPOSER_MIN_H}px`;
    }
  }, [
    value,
    disabled,
    onSend,
    onSlashCommand,
    model,
    attachments,
    inputsQuery,
    conversationId,
    pinSkill,
    recommendedSkill,
  ]);

  const navigateSlash = useCallback(
    (dir: -1 | 1) => {
      if (!showSlash || filteredSlash.length === 0) return;
      setSlashIndex((prev) => {
        const next = prev + dir;
        if (next < 0) return filteredSlash.length - 1;
        if (next >= filteredSlash.length) return 0;
        return next;
      });
    },
    [showSlash, filteredSlash.length],
  );

  const completeSlash = useCallback(() => {
    const idx = Math.min(slashIndex, filteredSlash.length - 1);
    const cmd = filteredSlash[idx];
    if (!cmd) return;
    // Complete to the command name + trailing space so the user can type args.
    setValue(`${cmd.command} `);
    setShowSlash(false);
    setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const cursor = cmd.command.length + 1;
      el.setSelectionRange(cursor, cursor);
    }, 0);
  }, [slashIndex, filteredSlash]);

  const completeReference = useCallback(() => {
    const idx = Math.min(refIndex, filteredRefs.length - 1);
    const item = filteredRefs[idx];
    if (!item) return;
    insertReference(item);
  }, [filteredRefs, refIndex, insertReference]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (showRefPicker) {
      if (e.key === "Escape") {
        e.preventDefault();
        setShowRefPicker(false);
        setRefViaAt(false);
        return;
      }
      if (filteredRefs.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setRefIndex((i) => (i + 1) % filteredRefs.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setRefIndex((i) => (i - 1 + filteredRefs.length) % filteredRefs.length);
          return;
        }
        if ((e.key === "Enter" || e.key === "Tab") && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          completeReference();
          return;
        }
      }
    }
    if (showSlash && filteredSlash.length > 0) {
      if (e.key === "Escape") {
        e.preventDefault();
        setShowSlash(false);
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        navigateSlash(1);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        navigateSlash(-1);
        return;
      }
      if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        completeSlash();
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        completeSlash();
        return;
      }
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSend();
      return;
    }
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSend();
    }
  };

  const effectivePlaceholder = placeholder;
  // An editor sheet embeds this at the prototype's tighter scale (see conversation-density).
  const tight = useContext(ConversationDensityContext) === "panel";

  const insertSlashCommand = useCallback((command: string) => {
    setValue((prev) => {
      const trimmed = prev.trimStart();
      if (trimmed.startsWith(`${command} `) || trimmed.startsWith(`${command}\n`)) return prev;
      return prev === "" ? `${command} ` : `${command}\n${prev}`;
    });
    setShowSlash(false);
    setTimeout(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
  }, []);

  const extraSkillChips = useMemo(() => {
    // When a dedicated domain skill is already pinned (e.g. /member_manage in Member editor),
    // keep the strip focused on that skill; all other skills stay 1-click away in the `/` button.
    if (!showSkillChips || recommendedSkill) return [];
    return (skills ?? []).slice(0, 4);
  }, [showSkillChips, skills, recommendedSkill]);

  const showSkillStrip = recommendedSkill !== undefined || extraSkillChips.length > 0;

  const hasText = value.trim().length > 0;
  const canSend = hasText || attachments.length > 0;

  return (
    <div className={cn("pt-1", tight ? "px-3.5 pb-3.5" : "px-4 pb-4 sm:px-6")}>
      {conversationId !== "" && inputsQuery.data && (
        <ComposerInputQueue
          inputs={inputsQuery.data.inputs}
          busy={steerMut.isPending || editMut.isPending || cancelMut.isPending}
          onSteer={(inputId) => steerMut.mutate(inputId)}
          onSave={(inputId, text) => editMut.mutate({ inputId, text })}
          onCancel={(inputId) => cancelMut.mutate(inputId)}
        />
      )}
      <div className="relative mx-auto max-w-[min(760px,100%)]">
        {attachments.length > 0 && visionState.supportsVision === false && (
          <div
            data-testid="composer-vision-warning"
            className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-(--warn)/40 bg-(--warn)/10 px-3 py-2 text-[11px] text-(--warn)"
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <AlertTriangle className="size-3.5 shrink-0" />
              <span className="min-w-0 leading-snug">
                {t("Current model ({model}) is text-only and cannot view images.", {
                  model: visionState.effectiveModelLabel ?? visionState.effectiveModelId ?? "",
                })}
              </span>
            </div>
            {visionState.recommendedOverride && visionState.recommendedLabel && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => pickModel(visionState.recommendedOverride)}
                className="h-6 shrink-0 border-(--warn)/45 bg-(--panel)/90 text-[11px] text-(--ink) hover:border-(--primary)/60 hover:bg-(--panel)"
              >
                {t("Switch to {model}", { model: visionState.recommendedLabel })}
              </Button>
            )}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-1.5 pb-2">
            {attachments.map((a, i) => (
              <div
                key={i}
                className="relative size-12 rounded-md border border-(--hairline) overflow-hidden"
                title="Attached image"
              >
                {/* biome-ignore lint/performance/noImgElement: data: URI — next/image cannot optimize inline base64 */}
                <img
                  src={`data:${a.mediaType};base64,${a.base64}`}
                  alt="attached"
                  className="size-full  object-cover"
                />
                <button
                  type="button"
                  aria-label="Remove image"
                  onClick={() => setAttachments((prev) => prev.filter((_, idx) => idx !== i))}
                  className="absolute top-0 right-0 bg-black/60 text-white text-[10px]/4 px-1 "
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          onPaste={handlePaste}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
          className={cn(
            "rounded-2xl border bg-(--panel) transition-colors focus-within:border-(--primary)/50",
            dragging ? "border-(--primary) bg-(--primary)/5" : "border-(--hairline)",
            tight ? "px-3.5 pt-2.5" : "px-4 pt-3",
          )}
        >
          {showSkillStrip && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5 border-b border-(--hairline)/70 pb-2">
              {recommendedSkill && (
                <button
                  type="button"
                  onClick={() => {
                    if (recommendedSkill.available === false) return;
                    setPinSkill((prev) => !prev);
                  }}
                  title={
                    recommendedSkill.available === false
                      ? t("This skill is not installed on the current PA")
                      : pinSkill
                        ? t("Auto-attached on send — click to send without this skill")
                        : t("Click to re-enable this skill command on send")
                  }
                  className={cn(
                    "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] transition-colors",
                    recommendedSkill.available === false
                      ? "cursor-default border-(--warn)/35 bg-(--warn)/10 text-(--warn)"
                      : pinSkill
                        ? "border-(--primary)/45 bg-(--primary)/12 text-(--primary) hover:bg-(--primary)/18"
                        : "border-(--hairline) bg-transparent text-(--mute) hover:border-(--hairline-soft) hover:text-(--ink)",
                  )}
                >
                  <Sparkles className="size-3 shrink-0" />
                  <span className="font-mono font-medium">{recommendedSkill.command}</span>
                  {recommendedSkill.available === false ? (
                    <span className="text-[10px] opacity-85">{t("Not installed")}</span>
                  ) : (
                    <span className="text-[10px] opacity-80">
                      {pinSkill ? t("Auto-attached") : t("Off")}
                    </span>
                  )}
                </button>
              )}
              {recommendedSkill?.description && (
                <span className="min-w-0 truncate text-[10px] text-(--mute)">
                  {recommendedSkill.description}
                </span>
              )}
              {extraSkillChips.map((skill) => (
                <button
                  key={skill.command}
                  type="button"
                  onClick={() => insertSlashCommand(skill.command)}
                  title={skill.description}
                  className="inline-flex items-center gap-1 rounded-md border border-(--hairline) bg-white/3 px-1.5 py-0.5 font-mono text-[10px] text-(--mute) transition-colors hover:border-(--primary)/40 hover:text-(--ink)"
                >
                  {skill.command}
                </button>
              ))}
            </div>
          )}
          <Textarea
            ref={textareaRef}
            value={value}
            onChange={handleInput}
            onKeyDown={handleKeyDown}
            placeholder={disabled ? t("Replying…") : effectivePlaceholder}
            rows={1}
            disabled={disabled}
            aria-label={t("Message")}
            className={cn(
              "w-full resize-none border-0 bg-transparent p-0 leading-relaxed text-(--ink) placeholder:text-(--faint) focus-visible:border-transparent focus-visible:ring-0 disabled:cursor-not-allowed disabled:opacity-40",
              tight ? "text-[11px]" : "text-xs",
            )}
            style={{ minHeight: `${COMPOSER_MIN_H}px`, maxHeight: `${COMPOSER_MAX_H}px` }}
          />
          <div className="mt-1.5 flex items-center justify-between gap-2.5 pb-3">
            <div className="flex items-center gap-1.5">
              <input
                ref={fileInputRef}
                type="file"
                accept={ACCEPTED_IMAGE_TYPES}
                multiple
                onChange={handleFileChange}
                className="hidden"
                aria-label={t("Upload image")}
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                disabled={disabled}
                onClick={() => fileInputRef.current?.click()}
                title={t("Upload image")}
                aria-label={t("Upload image")}
                className="h-7 w-7 text-(--mute) hover:text-(--ink)"
              >
                <ImagePlus className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onClick={openRefPickerFromToolbar}
                title={t("Cite artifacts, wiki, workflows, projects…")}
                aria-label={t("Cite resources")}
                className={cn(
                  "h-7 gap-1 px-2 font-mono text-[11px] text-(--mute) hover:text-(--ink)",
                  showRefPicker && "bg-white/6 text-(--ink)",
                )}
              >
                <AtSign className="size-3" />
                <span className="hidden sm:inline">{t("Cite")}</span>
              </Button>
              <ModelPicker value={model} onChange={pickModel} />
              {(filteredSlash.length > 0 || (skills?.length ?? 0) > 0) && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowSlash((prev) => !prev)}
                  title={t("Commands and skills")}
                  aria-label={t("Commands and skills")}
                  className={cn(
                    "h-7 gap-1 px-2 font-mono text-[11px] text-(--mute) hover:text-(--ink)",
                    showSlash && "bg-white/6 text-(--ink)",
                  )}
                >
                  <Slash className="size-3" />
                  <span className="hidden sm:inline">{t("Commands")}</span>
                </Button>
              )}
            </div>
            <div className="flex items-center gap-2">
              {!tight && (
                <span className="hidden font-mono text-[10px] text-(--faint) sm:inline">
                  {t("Enter send · Shift+Enter newline")}
                </span>
              )}
              {isBusy && onStop && (
                <Button
                  type="button"
                  onClick={onStop}
                  size="icon"
                  className={cn(
                    "rounded-full bg-(--err)/15 text-(--err) hover:bg-(--err)/25",
                    tight ? "size-8" : "size-8",
                  )}
                  title={t("Stop run")}
                  aria-label={t("Stop")}
                >
                  <Square className="size-3 fill-current" />
                </Button>
              )}
              {(!isBusy || !onStop || canSend) && (
                <Button
                  type="button"
                  onClick={handleSend}
                  disabled={disabled || !canSend}
                  size="icon"
                  className={cn(
                    "rounded-full bg-(--primary) text-(--on-primary) hover:bg-(--primary)/90 disabled:opacity-35",
                    tight ? "size-8" : "size-8",
                  )}
                  title={isBusy ? t("Steer / queue message") : t("Send")}
                  aria-label={isBusy ? t("Steer") : t("Send")}
                >
                  <ArrowUp size={15} className="shrink-0" />
                </Button>
              )}
            </div>
          </div>
        </div>

        {/* Resource / URL reference picker popover with live right-hand preview */}
        {showRefPicker && (
          <div className="absolute bottom-full left-0 z-50 mb-2 w-[min(46rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-(--hairline) bg-(--panel) shadow-lg">
            <div className="flex items-center justify-between border-b border-(--hairline) px-3 py-2">
              <span className="text-[10px] uppercase tracking-[1.8px] text-(--faint)">
                {t("Cite resources")}
              </span>
              <span className="flex items-center gap-1 text-[10px] text-(--mute)">
                <CornerDownLeft size={10} /> {t("Insert")}
              </span>
            </div>
            {!refViaAt && (
              <div className="border-b border-(--hairline) px-2.5 py-2">
                <Input
                  ref={refSearchInputRef}
                  value={refQuery}
                  onChange={(e) => {
                    setRefQuery(e.target.value);
                    setRefIndex(0);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setShowRefPicker(false);
                      textareaRef.current?.focus();
                    } else if (e.key === "ArrowDown" && filteredRefs.length > 0) {
                      e.preventDefault();
                      setRefIndex((i) => (i + 1) % filteredRefs.length);
                    } else if (e.key === "ArrowUp" && filteredRefs.length > 0) {
                      e.preventDefault();
                      setRefIndex((i) => (i - 1 + filteredRefs.length) % filteredRefs.length);
                    } else if (e.key === "Enter" && filteredRefs.length > 0) {
                      e.preventDefault();
                      completeReference();
                    }
                  }}
                  placeholder={t("Filter artifacts, wiki, workflows, projects…")}
                  aria-label={t("Cite resources")}
                  className="h-7 text-xs"
                />
              </div>
            )}
            {availableRefKinds.length > 1 && (
              <div className="flex flex-wrap items-center gap-1 border-b border-(--hairline) px-2.5 py-1.5">
                <Button
                  type="button"
                  variant={refKind === "all" ? "secondary" : "ghost"}
                  size="xs"
                  onClick={() => {
                    setRefKind("all");
                    setRefIndex(0);
                  }}
                  className="h-6 px-2 text-[10px]"
                >
                  {t("All")}
                </Button>
                {availableRefKinds.map((kind) => (
                  <Button
                    key={kind}
                    type="button"
                    variant={refKind === kind ? "secondary" : "ghost"}
                    size="xs"
                    onClick={() => {
                      setRefKind(kind);
                      setRefIndex(0);
                    }}
                    className="h-6 px-2 text-[10px]"
                  >
                    {t(REF_KIND_LABELS[kind])}
                  </Button>
                ))}
              </div>
            )}
            <div className="flex max-h-72 min-h-44">
              <div className="min-w-0 flex-1 overflow-y-auto py-1" role="listbox">
                {refLoading && refItems.length === 0 ? (
                  <p className="p-3 text-xs text-(--mute)">{t("Loading resources…")}</p>
                ) : filteredRefs.length === 0 ? (
                  <p className="p-3 text-xs text-(--mute)">{t("No matching resources")}</p>
                ) : (
                  filteredRefs.map((item, i) => (
                    <button
                      key={`${item.kind}:${item.value}`}
                      type="button"
                      role="option"
                      aria-selected={i === refIndex}
                      onClick={() => insertReference(item)}
                      onMouseEnter={() => setRefIndex(i)}
                      className={cn(
                        "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors",
                        i === refIndex
                          ? "bg-white/6 text-(--ink)"
                          : "text-(--mute) hover:bg-white/4",
                      )}
                    >
                      <Badge variant="secondary" className="shrink-0 text-[10px]">
                        {t(REF_KIND_LABELS[item.kind])}
                      </Badge>
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-mono text-[11px] text-(--ink)">
                          {item.value}
                        </div>
                        {item.label !== item.value && (
                          <div className="truncate text-[10px] text-(--mute)">
                            {item.label}
                            {item.detail && item.detail !== item.label ? ` · ${item.detail}` : ""}
                          </div>
                        )}
                      </div>
                    </button>
                  ))
                )}
              </div>
              <ComposerRefPreview
                item={filteredRefs[Math.min(refIndex, filteredRefs.length - 1)] ?? null}
              />
            </div>
          </div>
        )}

        {/* Slash picker popover: commands first, then the skills this agent can load */}
        {showSlash && (
          <div className="absolute bottom-full left-0 z-50 mb-2 w-96 overflow-hidden rounded-xl border border-(--hairline) bg-(--panel)">
            <div className="flex items-center justify-between border-b border-(--hairline) px-3 py-2">
              <span className="text-[10px] uppercase tracking-[1.8px] text-(--faint)">
                {t("Commands and skills")}
              </span>
              <span className="flex items-center gap-1 text-[10px] text-(--mute)">
                <CornerDownLeft size={10} /> {t("Complete")}
              </span>
            </div>
            <div className="max-h-64 overflow-y-auto py-1" role="listbox">
              {filteredSlash.length === 0 ? (
                <p className="p-3 text-xs text-(--mute)">{t("No matching commands")}</p>
              ) : (
                filteredSlash.map((c, i) => (
                  <button
                    key={c.command}
                    type="button"
                    role="option"
                    aria-selected={i === slashIndex}
                    onClick={completeSlash}
                    onMouseEnter={() => setSlashIndex(i)}
                    className={`flex w-full items-center gap-2 px-3 py-2 text-left transition-colors ${
                      i === slashIndex ? "bg-white/4" : "hover:bg-white/4"
                    }`}
                  >
                    <span className="shrink-0 font-mono text-xs text-(--ink)">
                      {c.command}
                      {c.argsHint && <span className="text-(--mute)"> {c.argsHint}</span>}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-(--mute)">
                      {c.description}
                    </span>
                    {c.skill && <Badge variant="secondary">{t("Skill")}</Badge>}
                  </button>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
