import {
  type ComponentProps,
  type CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ALL_PROVIDERS,
  ChatProvider,
  ProviderProfile,
  providerDisplayName,
} from "../contract/types";
import {
  EffortLevel,
  ProviderModelOption,
  RuntimeFavoriteSelection,
  RuntimeRecentSelection,
  RuntimeRecentSource,
  RuntimeSelection,
  SpeedLevel,
  filterRuntimeCatalog,
  filterUnavailableProvidersForQuery,
  formatEffortLabel,
  formatTriggerLabel,
  loadFavorites,
  loadRecents,
  modelIdentityKey,
  normalizeEffort,
  normalizeSpeed,
  preferredModel,
  pushRecent,
  resolveModels,
  selectionKey,
  setFavorite,
  storeFavorites,
  type SearchableProviderRow,
} from "../runtime/modelCatalog";
import { ipc } from "../ipc";
import {
  providerCatalogContextKey,
  readCachedCatalog,
  useModelCatalogStore,
} from "../store/modelCatalogStore";
import { visibleProviderModels } from "../providerSettings";
import { Icons } from "./Icons";
import { IconButton } from "@/components/ui/icon-button";
import { ProviderIcon } from "./ProviderIcon";
import {
  alignRuntimeOptionToTop,
  nextRuntimeOptionIndex,
  shouldConsumeRuntimePickerOutsidePointer,
} from "./runtimePickerNavigation";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";

export type RuntimePickerChange = RuntimeSelection;

interface RuntimePickerProps {
  provider: ChatProvider;
  model: string;
  effort?: string | null;
  speed?: string | null;
  profiles: ProviderProfile[];
  workingDirectory?: string | null;
  hostId?: string | null;
  disabled?: boolean;
  placement?: "top" | "bottom";
  triggerVariant?: "control" | "ghost";
  retryVariant?: "outline" | "secondary";
  /** Prefix the trigger with the provider name (settings-style contexts). */
  triggerShowsProvider?: boolean;
  /** Optional picker state that delegates selection to a surrounding context. */
  inheritLabel?: string;
  inheritDescription?: string;
  inherited?: boolean;
  onUseInherited?: () => void;
  guardParentDialogDismissal?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChange: (next: RuntimePickerChange) => void;
}

interface DraftRuntimeSelection extends RuntimeSelection {
  source: RuntimeRecentSource;
}

interface SearchResult {
  provider: ChatProvider;
  providerLabel: string;
  option: ProviderModelOption;
}

type RuntimeRailSelection = ChatProvider | "favorites" | "recents";
type RuntimeNavigationColumn = "providers" | "models" | "effort" | "inherit";

const PROVIDER_RAIL_BASE_HEIGHT = 86;
const PROVIDER_RAIL_ROW_HEIGHT = 35;
// Search (39px), effort (64px), and the popover's two 1px borders.
const POPOVER_FIXED_CHROME_HEIGHT = 105;
const MODEL_TOOLTIP_DELAY = 700;

function modelCommandValue(provider: ChatProvider, model: string): string {
  return `model:${provider}:${model}`;
}

function searchCommandValue(provider: ChatProvider, model: string): string {
  return `search:${provider}:${model}`;
}

function recentCommandValue(recent: RuntimeRecentSelection): string {
  return `recent:${selectionKey(recent)}`;
}

function favoriteCommandValue(favorite: RuntimeFavoriteSelection): string {
  return `favorite:${modelIdentityKey(favorite)}`;
}

function RuntimeRailButton({
  tooltip,
  disabled,
  children,
  ...props
}: ComponentProps<typeof Button> & { tooltip: string }) {
  return (
    <Tooltip>
      {disabled ? (
        <TooltipTrigger
          render={<span className="flex w-full" aria-label={tooltip} tabIndex={0} />}
        >
          <Button data-runtime-rail-button disabled {...props}>{children}</Button>
        </TooltipTrigger>
      ) : (
        <TooltipTrigger render={<Button data-runtime-rail-button {...props} />}>
          {children}
        </TooltipTrigger>
      )}
      <TooltipContent side="left">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function RuntimeModelOption({
  tooltip,
  children,
  ...props
}: ComponentProps<typeof CommandItem> & { tooltip?: string }) {
  if (!tooltip) return <CommandItem {...props}>{children}</CommandItem>;
  return (
    <Tooltip>
      <TooltipTrigger render={<CommandItem {...props} />}>
        {children}
      </TooltipTrigger>
      <TooltipContent side="right">{tooltip}</TooltipContent>
    </Tooltip>
  );
}

function selectionDisplayText(
  selection: RuntimeSelection,
  options?: ProviderModelOption[],
): string {
  const { model, knobs } = formatTriggerLabel(selection, options);
  return [model, ...knobs].join(" · ");
}

function ModelFavoriteButton({
  favorite,
  active,
  onToggle,
}: {
  favorite: RuntimeFavoriteSelection;
  active: boolean;
  onToggle: (favorite: RuntimeFavoriteSelection) => void;
}) {
  const label = active ? "Remove from favorites" : "Add to favorites";
  return (
    <IconButton
      type="button"
      size="icon-xs"
      className="runtime-favorite-toggle"
      label={label}
      tooltip={label}
      aria-pressed={active}
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onToggle(favorite);
      }}
    >
      <Icons.star fill={active ? "currentColor" : "none"} />
    </IconButton>
  );
}

export function RuntimePicker({
  provider,
  model,
  effort = null,
  speed = null,
  profiles,
  workingDirectory = null,
  hostId = null,
  disabled = false,
  placement = "top",
  triggerVariant = "control",
  retryVariant = "outline",
  triggerShowsProvider = false,
  inheritLabel,
  inheritDescription,
  inherited = false,
  onUseInherited,
  guardParentDialogDismissal = false,
  onOpenChange,
  onChange,
}: RuntimePickerProps) {
  const committedSelection = useMemo<RuntimeSelection>(() => ({
    provider,
    model: model || "Default",
    effort: (effort as EffortLevel | null) || null,
    speed: (speed as SpeedLevel | null) || null,
  }), [effort, model, provider, speed]);

  const recentsContextKey = useMemo(() => JSON.stringify({
    workingDirectory: workingDirectory ?? "",
    profiles: profiles.map((profile) => ({
      id: profile.id,
      provider: profile.provider,
    })),
  }), [profiles, workingDirectory]);

  const catalogContextKey = useMemo(
    () => providerCatalogContextKey(profiles, workingDirectory, hostId),
    [profiles, workingDirectory, hostId],
  );
  const cachedCatalogEntries = useMemo(
    () => readCachedCatalog(catalogContextKey),
    [catalogContextKey],
  );
  const catalogContext = useModelCatalogStore((state) => state.contexts[catalogContextKey]);
  const ensureCatalogModels = useModelCatalogStore((state) => state.ensureModels);
  const prefetchCatalogs = useModelCatalogStore((state) => state.prefetch);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState<DraftRuntimeSelection>({
    ...committedSelection,
    source: "catalog",
  });
  const [recents, setRecents] = useState<RuntimeRecentSelection[]>(() =>
    loadRecents(recentsContextKey));
  const [favorites, setFavorites] = useState<RuntimeFavoriteSelection[]>(() =>
    loadFavorites(hostId));
  const [railSelection, setRailSelection] = useState<RuntimeRailSelection>(provider);
  const [activeCommandValue, setActiveCommandValue] = useState(
    modelCommandValue(provider, model || "Default"),
  );
  const pickerId = useId();
  const searchId = `${pickerId}-search`;
  const keyboardHelpId = `${pickerId}-keyboard-help`;

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const shouldRevealSelectedRef = useRef(false);
  const outsideGestureCleanupRef = useRef<(() => void) | null>(null);
  const pickerOpenRef = useRef(false);
  const railTouchedRef = useRef(false);
  const favoritesRef = useRef(favorites);
  const favoriteMutationRef = useRef<Promise<void>>(Promise.resolve());
  const favoritesHostKeyRef = useRef(hostId?.trim() || "local");
  favoritesHostKeyRef.current = hostId?.trim() || "local";
  const catalogEntries = catalogContext?.entries ?? cachedCatalogEntries;

  const updateOpen = useCallback((nextOpen: boolean) => {
    pickerOpenRef.current = nextOpen;
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  }, [onOpenChange]);

  const guardParentDialogThroughOutsideClick = useCallback(() => {
    outsideGestureCleanupRef.current?.();
    let active = true;
    let fallbackTimer = 0;
    const cleanup = () => {
      if (!active) return;
      active = false;
      window.clearTimeout(fallbackTimer);
      window.removeEventListener("pointerup", consumeRemainder, true);
      window.removeEventListener("pointercancel", consumeRemainder, true);
      window.removeEventListener("click", consumeRemainder, true);
      outsideGestureCleanupRef.current = null;
    };
    const release = () => {
      if (!active) return;
      cleanup();
      onOpenChange?.(false);
    };
    function consumeRemainder(event: Event) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.type === "click" || event.type === "pointercancel") release();
    }
    window.addEventListener("pointerup", consumeRemainder, true);
    window.addEventListener("pointercancel", consumeRemainder, true);
    window.addEventListener("click", consumeRemainder, true);
    fallbackTimer = window.setTimeout(release, 1_000);
    outsideGestureCleanupRef.current = cleanup;
  }, [onOpenChange]);

  useEffect(() => () => outsideGestureCleanupRef.current?.(), []);

  useEffect(() => {
    setRecents(loadRecents(recentsContextKey));
  }, [recentsContextKey]);

  const favoritesHostKey = hostId?.trim() || "local";
  const applyHostFavorites = useCallback((next: RuntimeFavoriteSelection[]) => {
    const stored = storeFavorites(hostId, next);
    favoritesRef.current = stored;
    setFavorites(stored);
    return stored;
  }, [hostId]);
  const refreshFavorites = useCallback(async () => {
    const requestedHost = favoritesHostKey;
    try {
      const next = await ipc.runtimeFavorites(hostId);
      if (favoritesHostKeyRef.current !== requestedHost) return favoritesRef.current;
      return applyHostFavorites(next);
    } catch {
      return favoritesRef.current;
    }
  }, [applyHostFavorites, favoritesHostKey, hostId]);

  useEffect(() => {
    const cached = loadFavorites(hostId);
    favoritesRef.current = cached;
    setFavorites(cached);
    void refreshFavorites();
    let active = true;
    let unlisten: (() => void) | undefined;
    void ipc.onRuntimeFavoritesChanged(hostId, (next) => {
      if (active) applyHostFavorites(next);
    }).then((cleanup) => {
      if (active) unlisten = cleanup;
      else cleanup();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [applyHostFavorites, hostId, refreshFavorites]);

  const ensureModels = useCallback((
    target: ChatProvider,
    force = false,
    selectedModel?: string,
  ): Promise<void> =>
    ensureCatalogModels({
      contextKey: catalogContextKey,
      provider: target,
      profiles,
      workingDirectory,
      hostId,
      selectedModel,
      force,
    }), [catalogContextKey, ensureCatalogModels, hostId, profiles, workingDirectory]);

  const profileRows: SearchableProviderRow[] = useMemo(() => {
    return ALL_PROVIDERS.map((candidate) => {
      const profile = profiles.find((item) => item.provider === candidate);
      return {
        provider: candidate,
        label: profile?.displayName || providerDisplayName(candidate),
        enabled: profile?.isEnabled ?? true,
        color: profile?.colorHex ?? "var(--muted-foreground)",
        models: visibleProviderModels(
          profile,
          resolveModels(candidate, catalogEntries[candidate]?.models),
        ),
      };
    });
  }, [catalogEntries, profiles]);

  const activeDraftModels = profileRows.find((row) => row.provider === draft.provider)?.models ?? [];
  const triggerModels = resolveModels(provider, catalogEntries[provider]?.models);
  const providerTriggerLabel = triggerShowsProvider
    ? profiles.find((profile) => profile.provider === provider)?.displayName
      || providerDisplayName(provider)
    : null;
  const triggerDisplayText = inherited && inheritLabel
    ? inheritLabel
    : providerTriggerLabel
      ? `${providerTriggerLabel} · ${selectionDisplayText(committedSelection, triggerModels)}`
      : selectionDisplayText(committedSelection, triggerModels);
  const activeDraftModel = activeDraftModels.find((option) => option.model === draft.model);
  const draftEffortLevels = activeDraftModel?.effortLevels?.length
    ? activeDraftModel.effortLevels
    : null;
  const effortLabel = draft.provider === "opencode" ? "Variant" : "Effort";

  const enabledProviders = useMemo(
    () => profileRows.filter((row) => row.enabled).map((row) => row.provider),
    [profileRows],
  );
  const filtered = useMemo(
    () => filterRuntimeCatalog(profileRows, draft.provider, query),
    [draft.provider, profileRows, query],
  );
  // Size the results viewport from the unfiltered provider rail so searching
  // only changes its contents, never the popover frame or anchor placement.
  const providerRailHeight = PROVIDER_RAIL_BASE_HEIGHT
    + Math.max(enabledProviders.length, 1) * PROVIDER_RAIL_ROW_HEIGHT;
  const canInherit = !!inheritLabel && !!onUseInherited;
  const desiredPopoverHeight = POPOVER_FIXED_CHROME_HEIGHT
    + (canInherit ? 45 : 0)
    + providerRailHeight;

  const searchResults = useMemo<SearchResult[]>(() => {
    if (!query.trim()) return [];
    const activeProfile = profileRows.find((row) => row.provider === draft.provider);
    const activeHits = filtered.models.map((option) => ({
      provider: draft.provider,
      providerLabel: activeProfile?.label ?? providerDisplayName(draft.provider),
      option,
    }));
    const hits = [...activeHits, ...filtered.modelHitsAcrossProviders];
    // Selection changes the active provider. Keep search results in catalog
    // order so the selected row gains its checkmark without jumping position.
    return profileRows.flatMap((row) =>
      hits.filter((result) => result.provider === row.provider));
  }, [draft.provider, filtered.modelHitsAcrossProviders, filtered.models, profileRows, query]);

  const visibleRecents = useMemo(() => recents.filter((recent) => {
    const row = profileRows.find((candidate) => candidate.provider === recent.provider);
    if (!row?.enabled) return false;
    if (recent.source === "custom") return true;
    const entry = catalogEntries[recent.provider];
    if (entry?.status !== "live" && entry?.status !== "cached") return false;
    return row.models.some((option) => option.model === recent.model);
  }), [catalogEntries, profileRows, recents]);

  const visibleFavorites = useMemo(() => favorites.filter((favorite) => {
    const row = profileRows.find((candidate) => candidate.provider === favorite.provider);
    if (!row?.enabled) return false;
    if (favorite.source === "custom") return true;
    const entry = catalogEntries[favorite.provider];
    if (entry?.status === "unavailable") return false;
    if (entry?.status !== "live" && entry?.status !== "cached") return true;
    return row.models.some((option) => option.model === favorite.model);
  }), [catalogEntries, favorites, profileRows]);
  const favoriteKeys = useMemo(
    () => new Set(favorites.map(modelIdentityKey)),
    [favorites],
  );

  const queryLoading = !!query.trim() && enabledProviders.some((candidate) => {
    const status = catalogEntries[candidate]?.status ?? "idle";
    return status === "idle" || status === "loading";
  });
  const unavailableProviders = enabledProviders.filter((candidate) =>
    catalogEntries[candidate]?.status === "unavailable");
  const searchUnavailableProviders = filterUnavailableProvidersForQuery(
    profileRows,
    unavailableProviders,
    query,
  );
  const selectedCatalogEntry = catalogEntries[draft.provider];
  const showingFavorites = !query.trim() && railSelection === "favorites";
  const showingRecents = !query.trim() && railSelection === "recents";
  const visibleCommandValues = useMemo(() => {
    if (query.trim()) {
      return searchResults.map((result) =>
        searchCommandValue(result.provider, result.option.model));
    }
    if (showingFavorites) return visibleFavorites.map(favoriteCommandValue);
    if (showingRecents) return visibleRecents.map(recentCommandValue);
    return activeDraftModels.map((option) => modelCommandValue(draft.provider, option.model));
  }, [
    activeDraftModels,
    draft.provider,
    query,
    searchResults,
    showingFavorites,
    showingRecents,
    visibleFavorites,
    visibleRecents,
  ]);

  useEffect(() => {
    if (!open) return;
    const preferred = query.trim()
      ? visibleCommandValues[0]
      : showingFavorites
        ? visibleCommandValues.find((_, index) =>
            modelIdentityKey(visibleFavorites[index]) === modelIdentityKey(draft))
        : showingRecents
        ? visibleCommandValues.find((_, index) =>
            selectionKey(visibleRecents[index]) === selectionKey(draft))
        : visibleCommandValues.find((value) =>
            value === modelCommandValue(draft.provider, draft.model));
    setActiveCommandValue(preferred ?? visibleCommandValues[0] ?? "");
  }, [
    draft,
    open,
    query,
    showingFavorites,
    showingRecents,
    visibleCommandValues,
    visibleFavorites,
    visibleRecents,
  ]);

  useEffect(() => {
    void prefetchCatalogs({
      contextKey: catalogContextKey,
      providers: enabledProviders,
      profiles,
      workingDirectory,
      hostId,
    });
  }, [catalogContextKey, enabledProviders, hostId, prefetchCatalogs, profiles, workingDirectory]);

  useEffect(() => {
    if (!open) return;
    const entry = catalogEntries[draft.provider];
    if ((entry?.status !== "live" && entry?.status !== "cached") || !entry.models.length) return;
    const selectedModel = entry.models.find((option) => option.model === draft.model);
    if (selectedModel) {
      setDraft((current) => current.provider === draft.provider
        ? {
            ...current,
            source: "catalog",
            effort: normalizeEffort(current.provider, current.effort, selectedModel),
          }
        : current);
      return;
    }
    if (draft.source !== "catalog") return;
    const nextModel = preferredModel(entry.models);
    const nextOption = entry.models.find((option) => option.model === nextModel);
    setDraft((current) => current.provider === draft.provider && current.source === "catalog"
      ? {
          ...current,
          model: nextModel,
          effort: normalizeEffort(current.provider, current.effort, nextOption),
        }
      : current);
  }, [catalogEntries, draft.model, draft.provider, draft.source, open]);

  useEffect(() => {
    if (!disabled || !open) return;
    updateOpen(false);
  }, [disabled, open, updateOpen]);

  useEffect(() => {
    if (!open || !guardParentDialogDismissal) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        const targetInsideParentDialog = target instanceof Element
          && Boolean(target.closest('[data-slot="dialog-content"]'));
        if (shouldConsumeRuntimePickerOutsidePointer(
          guardParentDialogDismissal,
          targetInsideParentDialog,
        )) {
          event.preventDefault();
          event.stopImmediatePropagation();
          guardParentDialogThroughOutsideClick();
          setQuery("");
          setOpen(false);
        }
      }
    };
    window.addEventListener("pointerdown", closeOnOutsidePointer, true);
    return () => window.removeEventListener("pointerdown", closeOnOutsidePointer, true);
  }, [guardParentDialogDismissal, guardParentDialogThroughOutsideClick, open]);

  useLayoutEffect(() => {
    if (!open || query.trim() || showingFavorites || showingRecents
      || !shouldRevealSelectedRef.current) return;
    const selected = modelListRef.current?.querySelector<HTMLElement>(
      '[data-runtime-column="models"][data-checked]',
    );
    if (!selected || !modelListRef.current) return;
    alignRuntimeOptionToTop(modelListRef.current, selected);
    shouldRevealSelectedRef.current = false;
  }, [activeDraftModels, draft.model, open, query, showingFavorites, showingRecents]);

  const openPicker = () => {
    const knownModels = resolveModels(provider, catalogEntries[provider]?.models);
    const source = committedSelection.model.toLowerCase() === "default"
      || knownModels.some((option) => option.model === committedSelection.model)
      ? "catalog"
      : "custom";
    const persistedFavorites = favoritesRef.current;
    const availableFavorites = persistedFavorites.filter((favorite) => {
      const row = profileRows.find((candidate) => candidate.provider === favorite.provider);
      if (!row?.enabled) return false;
      if (favorite.source === "custom") return true;
      const entry = catalogEntries[favorite.provider];
      if (entry?.status === "unavailable") return false;
      if (entry?.status !== "live" && entry?.status !== "cached") return true;
      return row.models.some((option) => option.model === favorite.model);
    });
    const openToFavorites = availableFavorites.length > 0;
    const selectedFavorite = availableFavorites.find((favorite) =>
      modelIdentityKey(favorite) === modelIdentityKey(committedSelection));
    setDraft({ ...committedSelection, source });
    setFavorites(persistedFavorites);
    setQuery("");
    railTouchedRef.current = false;
    setRailSelection(openToFavorites ? "favorites" : provider);
    setActiveCommandValue(openToFavorites
      ? favoriteCommandValue(selectedFavorite ?? availableFavorites[0])
      : modelCommandValue(provider, committedSelection.model));
    shouldRevealSelectedRef.current = !openToFavorites;
    updateOpen(true);
    void refreshFavorites().then((next) => {
      if (!pickerOpenRef.current || railTouchedRef.current || next.length === 0) return;
      const available = next.filter((favorite) => {
        const row = profileRows.find((candidate) => candidate.provider === favorite.provider);
        if (!row?.enabled) return false;
        if (favorite.source === "custom") return true;
        const entry = catalogEntries[favorite.provider];
        if (entry?.status === "unavailable") return false;
        if (entry?.status !== "live" && entry?.status !== "cached") return true;
        return row.models.some((option) => option.model === favorite.model);
      });
      if (available.length === 0) return;
      const selected = available.find((favorite) =>
        modelIdentityKey(favorite) === modelIdentityKey(committedSelection));
      setRailSelection("favorites");
      setActiveCommandValue(favoriteCommandValue(selected ?? available[0]));
      shouldRevealSelectedRef.current = false;
    });
    const selectedOption = knownModels.find(
      (option) => option.model === committedSelection.model,
    );
    if (provider === "omp" && !selectedOption?.effortLevels?.length) {
      void ensureModels(provider, true, committedSelection.model);
    }
  };

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) {
      openPicker();
    } else {
      updateOpen(false);
      setQuery("");
    }
  };

  const chooseProvider = (nextProvider: ChatProvider) => {
    const row = profileRows.find((candidate) => candidate.provider === nextProvider);
    if (!row?.enabled) return;
    const nextModel = preferredModel(row.models);
    setDraft({
      provider: nextProvider,
      model: nextModel,
      effort: null,
      speed: null,
      source: "catalog",
    });
    setQuery("");
    railTouchedRef.current = true;
    setRailSelection(nextProvider);
    void ensureModels(
      nextProvider,
      nextProvider === "omp",
      nextProvider === "omp" ? nextModel : undefined,
    );
  };

  const chooseModel = (
    nextProvider: ChatProvider,
    nextModel: string,
    preserveRailSelection = false,
  ) => {
    const providerChanged = nextProvider !== draft.provider;
    const nextOption = catalogEntries[nextProvider]?.models?.find(
      (option) => option.model === nextModel,
    );
    const nextDraft: DraftRuntimeSelection = {
      provider: nextProvider,
      model: nextModel,
      effort: providerChanged
        ? null
        : normalizeEffort(nextProvider, draft.effort, nextOption),
      speed: providerChanged ? null : normalizeSpeed(nextProvider, draft.speed),
      source: "catalog",
    };
    setDraft(nextDraft);
    if (!preserveRailSelection) setRailSelection(nextProvider);
    void ensureModels(
      nextProvider,
      nextProvider === "omp",
      nextProvider === "omp" ? nextModel : undefined,
    );
    commitSelection(nextDraft);
  };

  const chooseRecent = (recent: RuntimeRecentSelection) => {
    const row = profileRows.find((candidate) => candidate.provider === recent.provider);
    if (!row?.enabled) return;
    const entry = catalogEntries[recent.provider];
    if (recent.source !== "custom") {
      if (entry?.status !== "live" && entry?.status !== "cached") return;
      if (!entry.models?.some((option) => option.model === recent.model)) return;
    }
    const nextDraft: DraftRuntimeSelection = {
      provider: recent.provider,
      model: recent.model,
      effort: normalizeEffort(
        recent.provider,
        recent.effort,
        entry?.models?.find((option) => option.model === recent.model),
      ),
      speed: normalizeSpeed(recent.provider, recent.speed),
      source: recent.source ?? "catalog",
    };
    setDraft(nextDraft);
    setQuery("");
    void ensureModels(
      recent.provider,
      recent.provider === "omp",
      recent.provider === "omp" ? recent.model : undefined,
    );
    commitSelection(nextDraft);
  };

  const chooseFavorite = (favorite: RuntimeFavoriteSelection) => {
    if (favorite.source === "custom") {
      chooseRecent({ ...favorite, effort: null, speed: null });
      return;
    }
    chooseModel(favorite.provider, favorite.model, true);
  };

  const handleToggleFavorite = (favorite: RuntimeFavoriteSelection) => {
    const key = modelIdentityKey(favorite);
    const wasFavorite = favoritesRef.current.some((item) => modelIdentityKey(item) === key);
    const next = setFavorite(favorite, !wasFavorite, favoritesRef.current);
    favoritesRef.current = next;
    setFavorites(next);
    if (showingFavorites && wasFavorite
      && visibleFavorites.every((item) => modelIdentityKey(item) === key)) {
      setRailSelection(draft.provider);
      setActiveCommandValue(modelCommandValue(draft.provider, draft.model));
      shouldRevealSelectedRef.current = true;
    }
    const requestedHost = favoritesHostKey;
    favoriteMutationRef.current = favoriteMutationRef.current
      .catch(() => undefined)
      .then(async () => {
        const confirmed = await ipc.setRuntimeFavorite(favorite, !wasFavorite, hostId);
        if (favoritesHostKeyRef.current === requestedHost) applyHostFavorites(confirmed);
      })
      .catch(async () => {
        if (favoritesHostKeyRef.current === requestedHost) await refreshFavorites();
      });
  };

  const setEffort = (value: EffortLevel | null) => {
    const nextDraft = { ...draft, effort: value };
    setDraft(nextDraft);
    commitSelection(nextDraft);
  };

  const commitSelection = (selection: DraftRuntimeSelection) => {
    const selectedModel = catalogEntries[selection.provider]?.models?.find(
      (option) => option.model === selection.model,
    );
    const cleaned: RuntimePickerChange = {
      provider: selection.provider,
      model: selection.model || "Default",
      effort: normalizeEffort(selection.provider, selection.effort, selectedModel),
      speed: normalizeSpeed(selection.provider, selection.speed),
    };
    onChange(cleaned);
    setRecents(pushRecent(
      cleaned,
      recentsContextKey,
      recents,
      selection.source,
    ));
  };

  const handlePopoverKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const targetButton = target.closest<HTMLElement>("[data-runtime-navigable]");
    const targetColumn = targetButton?.dataset.runtimeColumn as RuntimeNavigationColumn | undefined;
    const optionsInColumn = (column: RuntimeNavigationColumn) => Array.from(
      popoverRef.current?.querySelectorAll<HTMLElement>(
        `[data-runtime-navigable][data-runtime-column="${column}"]:not(:disabled)`,
      ) ?? [],
    );
    const preferredInColumn = (column: RuntimeNavigationColumn) => {
      const options = optionsInColumn(column);
      return options.find((option) => option.getAttribute("aria-pressed") === "true")
        ?? options[0];
    };

    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      if (targetColumn === "effort") return;
      if (target === searchRef.current && event.key === "ArrowRight") return;
      const nextColumn: RuntimeNavigationColumn = event.key === "ArrowLeft"
        ? "providers"
        : "models";
      if (targetColumn === nextColumn) return;
      const option = nextColumn === "models"
        ? searchRef.current
        : preferredInColumn(nextColumn);
      if (!option) return;
      event.preventDefault();
      event.stopPropagation();
      option.focus();
      return;
    }

    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (target.tagName === "INPUT" && target !== searchRef.current) return;
    if (target === searchRef.current || targetColumn === "models") return;
    const column = targetColumn ?? "models";
    const navigable = optionsInColumn(column);
    if (navigable.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const currentIndex = targetButton ? navigable.indexOf(targetButton) : -1;
    const nextIndex = nextRuntimeOptionIndex(
      navigable.length,
      currentIndex,
      event.key === "ArrowDown" ? "next" : "previous",
    );
    if (nextIndex !== null) navigable[nextIndex]?.focus();
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <div className="runtime-picker" ref={rootRef}>
        <PopoverTrigger
          render={(
            <Button
              ref={triggerRef}
              type="button"
              variant={triggerVariant}
              className="w-full justify-start"
              aria-label={`Provider and model selection: ${triggerDisplayText}`}
              disabled={disabled}
            />
          )}
        >
          {inherited
            ? <Icons.shuffle data-icon="inline-start" />
            : <ProviderIcon provider={provider} size={14} style={{ width: 14, height: 14 }} />}
          <span className="min-w-0 flex-1 truncate text-left">{triggerDisplayText}</span>
          <Icons.chevronDown data-icon="inline-end" />
        </PopoverTrigger>

        <PopoverContent
          ref={popoverRef}
          className="runtime-popover"
          align="start"
          collisionAvoidance={{ side: "none", align: "shift", fallbackAxisSide: "none" }}
          collisionPadding={12}
          initialFocus={searchRef}
          positionMethod="fixed"
          side={placement}
          sideOffset={7}
          aria-label="Provider and model selection"
          aria-describedby={keyboardHelpId}
          style={{
            "--runtime-popover-height": `${desiredPopoverHeight}px`,
            "--runtime-provider-rail-height": `${providerRailHeight}px`,
          } as CSSProperties}
          onKeyDownCapture={handlePopoverKeyDown}
          onMouseDown={(event) => {
            // Keep pointer selection in the search field so provider and
            // effort clicks do not make a clipped rail auto-scroll.
            if ((event.target as HTMLElement).closest("button")) event.preventDefault();
          }}
        >
          <Command
            className="runtime-command"
            shouldFilter={false}
            loop
            value={activeCommandValue}
            onValueChange={setActiveCommandValue}
          >
            <p id={keyboardHelpId} className="sr-only">
              Use up and down arrow keys to move within a list, left and right arrow keys to move
              between providers and models, Enter to select, and Escape to close.
            </p>
            <CommandInput
              id={searchId}
              ref={searchRef}
              value={query}
              aria-label="Search models and providers"
              placeholder="Search models, providers…"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              onValueChange={setQuery}
            />

            {canInherit && (
              <div className="runtime-inherit-option">
                <Button
                  type="button"
                  variant={inherited ? "secondary" : "ghost"}
                  className="h-auto w-full justify-start text-left"
                  aria-pressed={inherited}
                  data-runtime-navigable
                  data-runtime-column="inherit"
                  onClick={onUseInherited}
                >
                  <Icons.shuffle data-icon="inline-start" />
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>{inheritLabel}</span>
                    {inheritDescription && (
                      <span className="text-xs text-muted-foreground">{inheritDescription}</span>
                    )}
                  </span>
                  {inherited && <Icons.check aria-hidden="true" />}
                </Button>
              </div>
            )}

            <div className="runtime-columns">
              <div className="runtime-col providers">
                <div
                  className="runtime-options runtime-provider-rail"
                  role="group"
                  aria-label="Favorites, recent selections, and providers"
                >
                  <RuntimeRailButton
                    type="button"
                    variant={showingFavorites ? "secondary" : "ghost"}
                    className="h-auto min-h-8 w-full justify-center"
                    aria-pressed={showingFavorites}
                    aria-label="Favorite models"
                    tooltip="Favorite models"
                    data-runtime-navigable
                    data-runtime-column="providers"
                    onClick={() => {
                      railTouchedRef.current = true;
                      setRailSelection("favorites");
                      setQuery("");
                    }}
                  >
                    <Icons.star fill={showingFavorites ? "currentColor" : "none"} />
                  </RuntimeRailButton>
                  <RuntimeRailButton
                    type="button"
                    variant={showingRecents ? "secondary" : "ghost"}
                    className="h-auto min-h-8 w-full justify-center"
                    disabled={visibleRecents.length === 0}
                    aria-pressed={showingRecents}
                    aria-label="Recent selections"
                    tooltip={visibleRecents.length > 0 ? "Recent selections" : "No recent selections"}
                    data-runtime-navigable
                    data-runtime-column="providers"
                    onClick={() => {
                      railTouchedRef.current = true;
                      setRailSelection("recents");
                      setQuery("");
                    }}
                  >
                    <Icons.history />
                  </RuntimeRailButton>
                  <Separator className="runtime-provider-rail-divider" />
                  {filtered.providers.map((item) => {
                    const selected = !query.trim() && railSelection === item.provider;
                    return (
                      <RuntimeRailButton
                        type="button"
                        key={item.provider}
                        variant={selected ? "secondary" : "ghost"}
                        className="h-auto min-h-8 w-full justify-center"
                        disabled={!item.enabled}
                        aria-pressed={selected}
                        aria-label={`${item.label}${item.enabled ? "" : " (disabled)"}`}
                        tooltip={`${item.label}${item.enabled ? "" : " — Disabled"}`}
                        data-runtime-navigable
                        data-runtime-column="providers"
                        onClick={() => chooseProvider(item.provider)}
                      >
                        <ProviderIcon provider={item.provider} size={20} />
                      </RuntimeRailButton>
                    );
                  })}
                </div>
              </div>

              <Separator orientation="vertical" className="runtime-columns-separator" />

              <div className="runtime-col models">
                <div className="runtime-section-label">
                  {query.trim()
                    ? "Results"
                    : showingFavorites
                      ? "Favorites"
                      : showingRecents
                        ? "Recent"
                        : "Models"}
                </div>
                <TooltipProvider delay={MODEL_TOOLTIP_DELAY} timeout={0}>
                  <CommandList
                    ref={modelListRef}
                    className="runtime-options runtime-model-list"
                    aria-label={query.trim()
                      ? "Matching models"
                      : showingFavorites
                        ? "Favorite models"
                        : showingRecents
                          ? "Recent models"
                          : "Models"}
                  >
                  <CommandGroup className="runtime-model-group">
                    {query.trim() ? searchResults.map((result) => {
                      const selected = result.provider === draft.provider
                        && result.option.model === draft.model;
                      return (
                        <RuntimeModelOption
                          key={`${result.provider}:${result.option.model}`}
                          value={searchCommandValue(result.provider, result.option.model)}
                          className="runtime-model-option"
                          data-checked={selected ? "true" : undefined}
                          data-runtime-column="models"
                          aria-label={`${result.providerLabel} · ${result.option.displayName}`}
                          tooltip={[result.providerLabel, result.option.description]
                            .filter(Boolean).join(" · ")}
                          onSelect={() => chooseModel(result.provider, result.option.model)}
                        >
                          <ProviderIcon provider={result.provider} size={15} />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden">
                            <span className="truncate">{result.option.displayName}</span>
                            {result.option.description && (
                              <span className="truncate text-xs text-muted-foreground">
                                {result.option.description}
                              </span>
                            )}
                          </span>
                          <ModelFavoriteButton
                            favorite={{
                              provider: result.provider,
                              model: result.option.model,
                              source: "catalog",
                            }}
                            active={favoriteKeys.has(modelIdentityKey({
                              provider: result.provider,
                              model: result.option.model,
                            }))}
                            onToggle={handleToggleFavorite}
                          />
                        </RuntimeModelOption>
                      );
                    }) : showingFavorites ? visibleFavorites.map((favorite) => {
                      const favoriteRow = profileRows.find(
                        (candidate) => candidate.provider === favorite.provider,
                      );
                      const favoriteOption = favoriteRow?.models.find(
                        (option) => option.model === favorite.model,
                      );
                      const selected = modelIdentityKey(favorite) === modelIdentityKey(draft);
                      return (
                        <RuntimeModelOption
                          key={modelIdentityKey(favorite)}
                          value={favoriteCommandValue(favorite)}
                          className="runtime-model-option"
                          data-checked={selected ? "true" : undefined}
                          data-runtime-column="models"
                          aria-label={`${favoriteRow?.label
                            ?? providerDisplayName(favorite.provider)} · ${favoriteOption?.displayName
                            ?? favorite.model}`}
                          tooltip={favoriteOption?.description}
                          onSelect={() => chooseFavorite(favorite)}
                        >
                          <ProviderIcon provider={favorite.provider} size={15} />
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden">
                            <span className="truncate">
                              {favoriteOption?.displayName ?? favorite.model}
                            </span>
                            {favoriteOption?.description && (
                              <span className="truncate text-xs text-muted-foreground">
                                {favoriteOption.description}
                              </span>
                            )}
                          </span>
                          <ModelFavoriteButton
                            favorite={favorite}
                            active
                            onToggle={handleToggleFavorite}
                          />
                        </RuntimeModelOption>
                      );
                    }) : showingRecents ? visibleRecents.map((recent) => {
                      const recentModels = resolveModels(
                        recent.provider,
                        catalogEntries[recent.provider]?.models,
                      );
                      const recentDescription = recentModels.find(
                        (option) => option.model === recent.model,
                      )?.description;
                      const label = selectionDisplayText(recent, recentModels);
                      const selected = selectionKey(recent) === selectionKey(draft);
                      return (
                        <RuntimeModelOption
                          key={`${recent.provider}-${recent.model}-${recent.effort ?? ""}-${recent.speed ?? ""}`}
                          value={recentCommandValue(recent)}
                          className="runtime-model-option"
                          data-checked={selected ? "true" : undefined}
                          data-runtime-column="models"
                          aria-label={`${providerDisplayName(recent.provider)} · ${label}`}
                          tooltip={recentDescription}
                          onSelect={() => chooseRecent(recent)}
                        >
                          <ProviderIcon provider={recent.provider} size={15} />
                          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
                          <ModelFavoriteButton
                            favorite={{
                              provider: recent.provider,
                              model: recent.model,
                              source: recent.source ?? "catalog",
                            }}
                            active={favoriteKeys.has(modelIdentityKey(recent))}
                            onToggle={handleToggleFavorite}
                          />
                        </RuntimeModelOption>
                      );
                    }) : activeDraftModels.map((option) => {
                      const selected = option.model === draft.model
                        || (draft.model.toLowerCase() === "default"
                          && option.model.toLowerCase() === "default");
                      return (
                        <RuntimeModelOption
                          key={option.model}
                          value={modelCommandValue(draft.provider, option.model)}
                          className="runtime-model-option"
                          data-checked={selected ? "true" : undefined}
                          data-runtime-column="models"
                          tooltip={option.description}
                          onSelect={() => chooseModel(draft.provider, option.model)}
                        >
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5 overflow-hidden">
                            <span className="truncate">{option.displayName}</span>
                            {option.description && (
                              <span className="truncate text-xs text-muted-foreground">
                                {option.description}
                              </span>
                            )}
                          </span>
                          <ModelFavoriteButton
                            favorite={{
                              provider: draft.provider,
                              model: option.model,
                              source: "catalog",
                            }}
                            active={favoriteKeys.has(modelIdentityKey({
                              provider: draft.provider,
                              model: option.model,
                            }))}
                            onToggle={handleToggleFavorite}
                          />
                        </RuntimeModelOption>
                      );
                    })}
                  </CommandGroup>

                  {showingFavorites && visibleFavorites.length === 0 && (
                    <CommandEmpty className="runtime-empty">
                      No favorite models yet. Star a model to add it here.
                    </CommandEmpty>
                  )}
                  {query.trim() && searchResults.length === 0 && !queryLoading && (
                    <CommandEmpty className="runtime-empty">
                      No models or providers match “{query}”.
                    </CommandEmpty>
                  )}
                  </CommandList>
                </TooltipProvider>

                {!query.trim() && !showingFavorites && !showingRecents
                  && selectedCatalogEntry?.status === "unavailable" && (
                  <div className="runtime-status error" role="status">
                    <span>
                      Model discovery failed. No substitute models are being shown.
                      {selectedCatalogEntry.error ? ` ${selectedCatalogEntry.error}` : ""}
                    </span>
                    <Button
                      type="button"
                      variant={retryVariant}
                      size="sm"
                      data-runtime-navigable
                      data-runtime-column="models"
                      onClick={() => void ensureModels(draft.provider, true)}
                    >
                      Retry
                    </Button>
                  </div>
                )}
                {!!query.trim() && searchUnavailableProviders.length > 0 && !queryLoading && (
                  <div className="runtime-status error" role="status">
                    <span>
                      {searchUnavailableProviders.map((item) => {
                        const error = catalogEntries[item.provider]?.error;
                        return `${item.label}: ${error || "Model discovery failed."}`;
                      }).join(" ")}
                    </span>
                  </div>
                )}
              </div>
            </div>

            <div className="runtime-effort-slot h-16 min-h-16 shrink-0">
              <div className="runtime-knobs">
                <div className="runtime-knob-row">
                  <span className="runtime-section-label">{effortLabel}</span>
                  {draftEffortLevels ? (
                    <ToggleGroup
                      className="runtime-segmented"
                      size="sm"
                      aria-label={effortLabel}
                      value={[draft.effort ?? "default"]}
                      onValueChange={(values) => {
                        const value = values[0];
                        if (!value) return;
                        setEffort(value === "default" ? null : value as EffortLevel);
                      }}
                    >
                      <ToggleGroupItem
                        value="default"
                        className="min-w-0 flex-1 px-1.5"
                        title={`Use the provider's default ${effortLabel.toLowerCase()}`}
                        data-runtime-navigable
                        data-runtime-column="effort"
                      >
                        Default
                      </ToggleGroupItem>
                      {draftEffortLevels.map((level) => (
                        <ToggleGroupItem
                          key={level}
                          value={level}
                          className="min-w-0 flex-1 px-1.5"
                          data-runtime-navigable
                          data-runtime-column="effort"
                        >
                          {formatEffortLabel(level)}
                        </ToggleGroupItem>
                      ))}
                    </ToggleGroup>
                  ) : (
                    <span className="runtime-effort-empty">
                      {selectedCatalogEntry?.status === "live"
                        || selectedCatalogEntry?.status === "cached"
                        ? `No configurable ${effortLabel.toLowerCase()}`
                        : ""}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </Command>
        </PopoverContent>
      </div>
    </Popover>
  );
}
