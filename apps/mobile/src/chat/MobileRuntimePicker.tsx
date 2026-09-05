import { SymbolView } from "expo-symbols";
import MaskedView from "@react-native-masked-view/masked-view";
import BottomSheet, {
  BottomSheetScrollView,
  BottomSheetView,
  type BottomSheetMethods,
} from "@expo/ui/community/bottom-sheet";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MaxxHostClient } from "../connection/MaxxHostClient";
import { colors } from "../theme";
import type {
  ChatProvider,
  ProviderModelCatalog,
  ProviderProfile,
  RuntimeFavorite,
} from "../types";
import { horizontalOverflow, type HorizontalOverflow } from "./horizontalOverflow";
import {
  mobileEffortLabel,
  selectMobileEffort,
  selectMobileModel,
  type MobileRuntimeSelection,
} from "./mobileRuntimeSelection";
import { MobileProviderIcon } from "./MobileProviderIcon";

export type { MobileRuntimeSelection } from "./mobileRuntimeSelection";

function favoriteKey(favorite: Pick<RuntimeFavorite, "provider" | "model">) {
  return `${favorite.provider}|${favorite.model || "Default"}`;
}

type Props = MobileRuntimeSelection & {
  client: MaxxHostClient;
  profiles: ProviderProfile[];
  workingDirectory: string;
  disabled?: boolean;
  onChange: (selection: MobileRuntimeSelection) => void;
};

export function MobileRuntimePicker({
  client,
  provider,
  model,
  effort,
  speed,
  profiles,
  workingDirectory,
  disabled,
  onChange,
}: Props) {
  const insets = useSafeAreaInsets();
  const sheetRef = useRef<BottomSheetMethods>(null);
  const enabledProfiles = useMemo(
    () => profiles.filter((profile) => profile.isEnabled || profile.provider === provider),
    [profiles, provider],
  );
  const [draft, setDraft] = useState<MobileRuntimeSelection>({ provider, model, effort, speed });
  const [catalogs, setCatalogs] = useState<Partial<Record<ChatProvider, ProviderModelCatalog["models"]>>>({});
  const [favorites, setFavorites] = useState<RuntimeFavorite[]>([]);
  const [railSelection, setRailSelection] = useState<ChatProvider | "favorites">(provider);
  const [favoritesLoading, setFavoritesLoading] = useState(false);
  const [loadingProvider, setLoadingProvider] = useState<ChatProvider | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [providerOverflow, setProviderOverflow] = useState<HorizontalOverflow>({ left: false, right: false });
  const providerRailMetricsRef = useRef({ offsetX: 0, viewportWidth: 0, contentWidth: 0 });
  const [effortOverflow, setEffortOverflow] = useState<HorizontalOverflow>({ left: false, right: false });
  const effortRailMetricsRef = useRef({ offsetX: 0, viewportWidth: 0, contentWidth: 0 });
  const favoritesRef = useRef(favorites);
  const favoriteMutationRef = useRef<Promise<void>>(Promise.resolve());

  const applyFavorites = useCallback((next: RuntimeFavorite[]) => {
    favoritesRef.current = next;
    setFavorites(next);
  }, []);

  useEffect(() => {
    const unlisten = client.onEvent((event) => {
      if (event.event === "runtime-favorites://changed") {
        applyFavorites(event.payload as RuntimeFavorite[]);
      }
    });
    return () => {
      unlisten();
    };
  }, [applyFavorites, client]);

  const refreshProviderOverflow = useCallback(() => {
    const metrics = providerRailMetricsRef.current;
    const next = horizontalOverflow(metrics.offsetX, metrics.viewportWidth, metrics.contentWidth);
    setProviderOverflow((current) => (
      current.left === next.left && current.right === next.right ? current : next
    ));
  }, []);

  const refreshEffortOverflow = useCallback(() => {
    const metrics = effortRailMetricsRef.current;
    const next = horizontalOverflow(metrics.offsetX, metrics.viewportWidth, metrics.contentWidth);
    setEffortOverflow((current) => (
      current.left === next.left && current.right === next.right ? current : next
    ));
  }, []);

  const profileFor = useCallback(
    (candidate: ChatProvider) => profiles.find((profile) => profile.provider === candidate),
    [profiles],
  );

  const loadModels = useCallback(async (candidate: ChatProvider) => {
    if (catalogs[candidate]) return;
    setLoadingProvider(candidate);
    setCatalogError(null);
    try {
      const catalog = await client.request<ProviderModelCatalog>("list_provider_models", {
        provider: candidate,
        profileId: profileFor(candidate)?.id || null,
        workingDirectory,
      });
      setCatalogs((current) => ({ ...current, [candidate]: catalog.models }));
      if (catalog.error) setCatalogError(catalog.error);
    } catch (cause) {
      setCatalogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoadingProvider((current) => current === candidate ? null : current);
    }
  }, [catalogs, client, profileFor, workingDirectory]);

  const loadFavoriteCatalogs = useCallback((next: RuntimeFavorite[]) => {
    for (const favorite of next) void loadModels(favorite.provider);
  }, [loadModels]);

  const presentSheet = () => {
    setDraft({ provider, model, effort, speed });
    setRailSelection(provider);
    setCatalogError(null);
    void loadModels(provider);
    setFavoritesLoading(true);
    void client.request<RuntimeFavorite[]>("runtime_favorites").then((next) => {
      applyFavorites(next);
      if (next.length > 0) {
        setRailSelection("favorites");
        loadFavoriteCatalogs(next);
      }
    }).catch(() => undefined).finally(() => setFavoritesLoading(false));
    sheetRef.current?.present();
  };

  const currentProfile = profileFor(provider);
  const draftModels = catalogs[draft.provider] || [];
  const showingFavorites = railSelection === "favorites";
  const modelOptions = draft.provider === provider && !draftModels.some((option) => option.model === model)
    ? [{ model, displayName: model }, ...draftModels]
    : draftModels;
  const selectedDraftModel = (catalogs[draft.provider] || []).find(
    (option) => option.model === draft.model,
  ) || (draft.provider === provider && draft.model === model
    ? { model, displayName: model }
    : undefined);
  const favoriteKeys = new Set(favorites.map(favoriteKey));
  const favoriteRows = favorites.map((favorite) => ({
    favorite,
    profile: profileFor(favorite.provider),
    option: catalogs[favorite.provider]?.find((option) => option.model === favorite.model) || {
      model: favorite.model,
      displayName: favorite.model,
    },
  }));
  const effortLevels = Array.from(new Set([
    ...(selectedDraftModel?.effortLevels ?? []),
    ...(draft.effort ? [draft.effort] : []),
  ]));
  const triggerLabel = [
    currentProfile?.displayName || provider,
    model,
    effort ? mobileEffortLabel(effort) : null,
  ].filter(Boolean).join(" · ");

  const chooseProvider = (nextProvider: ChatProvider) => {
    setDraft({ provider: nextProvider, model: "", effort: null, speed: null });
    setRailSelection(nextProvider);
    setCatalogError(null);
    void loadModels(nextProvider);
  };

  const chooseModel = (option: ProviderModelCatalog["models"][number]) => {
    const next = selectMobileModel(draft, draft.provider, option);
    setDraft(next);
    onChange(next);
  };

  const chooseFavorite = (
    favorite: RuntimeFavorite,
    option: ProviderModelCatalog["models"][number],
  ) => {
    const next = selectMobileModel(draft, favorite.provider, option);
    setDraft(next);
    onChange(next);
  };

  const setFavoriteActive = (favorite: RuntimeFavorite, isFavorite: boolean) => {
    const without = favoritesRef.current.filter((item) => favoriteKey(item) !== favoriteKey(favorite));
    const optimistic = isFavorite ? [...without, favorite] : without;
    applyFavorites(optimistic);
    if (!isFavorite && railSelection === "favorites" && optimistic.length === 0) {
      setRailSelection(draft.provider);
      void loadModels(draft.provider);
    }
    favoriteMutationRef.current = favoriteMutationRef.current
      .catch(() => undefined)
      .then(async () => {
        const confirmed = await client.request<RuntimeFavorite[]>("set_runtime_favorite", {
          favorite,
          isFavorite,
        });
        applyFavorites(confirmed);
      })
      .catch(async () => {
        try {
          applyFavorites(await client.request<RuntimeFavorite[]>("runtime_favorites"));
        } catch {
          // Reconnect reconciliation will refresh the host-owned list.
        }
      });
  };

  const chooseEffort = (nextEffort: string | null) => {
    if (!draft.model) return;
    const next = selectMobileEffort(draft, nextEffort);
    setDraft(next);
    onChange(next);
  };

  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Harness and model: ${triggerLabel}`}
        disabled={disabled}
        onPress={presentSheet}
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed, disabled && styles.disabled]}
      >
        <MobileProviderIcon provider={provider} size={16} />
        <Text numberOfLines={1} style={styles.triggerText}>{triggerLabel}</Text>
      </Pressable>

      <BottomSheet
        ref={sheetRef}
        index={-1}
        snapPoints={["70%", "95%"]}
        enableDynamicSizing={false}
        enableContentPanningGesture={false}
        enablePanDownToClose
        backgroundStyle={styles.sheetBackground}
      >
        <BottomSheetView style={[styles.sheet, { paddingBottom: insets.bottom }]}>
          <Text style={styles.sectionLabel}>HARNESS</Text>
          <MaskedView
            style={styles.providerRailFrame}
            maskElement={(
              <View
                style={[
                  styles.providerMask,
                  providerOverflow.left && providerOverflow.right
                    ? styles.providerMaskBoth
                    : providerOverflow.left
                      ? styles.providerMaskLeft
                      : providerOverflow.right
                        ? styles.providerMaskRight
                        : styles.providerMaskNone,
                ]}
              />
            )}
          >
            <ScrollView
              horizontal
              alwaysBounceVertical={false}
              directionalLockEnabled
              onContentSizeChange={(contentWidth) => {
                providerRailMetricsRef.current.contentWidth = contentWidth;
                refreshProviderOverflow();
              }}
              onLayout={(event) => {
                providerRailMetricsRef.current.viewportWidth = event.nativeEvent.layout.width;
                refreshProviderOverflow();
              }}
              onScroll={(event) => {
                providerRailMetricsRef.current.offsetX = event.nativeEvent.contentOffset.x;
                refreshProviderOverflow();
              }}
              scrollEventThrottle={16}
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
              style={styles.providerScroller}
              contentContainerStyle={styles.providerRail}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Favorite models"
                accessibilityState={{ selected: showingFavorites }}
                onPress={() => {
                  setRailSelection("favorites");
                  loadFavoriteCatalogs(favoritesRef.current);
                }}
                style={({ pressed }) => [styles.providerChip, showingFavorites && styles.providerChipSelected, pressed && styles.pressed]}
              >
                <SymbolView name="star.fill" size={16} weight="semibold" tintColor={showingFavorites ? colors.text : colors.secondary} />
                <Text style={[styles.providerText, showingFavorites && styles.providerTextSelected]}>Favorites</Text>
              </Pressable>
              {enabledProfiles.map((profile) => {
                const selected = railSelection === profile.provider;
                return (
                  <Pressable
                    key={profile.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => chooseProvider(profile.provider)}
                    style={({ pressed }) => [styles.providerChip, selected && styles.providerChipSelected, pressed && styles.pressed]}
                  >
                    <MobileProviderIcon provider={profile.provider} size={17} />
                    <Text style={[styles.providerText, selected && styles.providerTextSelected]}>{profile.displayName}</Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </MaskedView>

          <Text style={styles.sectionLabel}>MODEL</Text>
          <BottomSheetScrollView style={styles.modelList} contentContainerStyle={styles.modelListContent}>
            {favoritesLoading && showingFavorites ? (
              <View style={styles.loadingRow}><ActivityIndicator color={colors.accent} /><Text style={styles.loadingText}>Loading favorites…</Text></View>
            ) : null}
            {!showingFavorites && loadingProvider === draft.provider ? (
              <View style={styles.loadingRow}><ActivityIndicator color={colors.accent} /><Text style={styles.loadingText}>Loading models…</Text></View>
            ) : null}
            {!showingFavorites && loadingProvider !== draft.provider && catalogError ? <Text style={styles.errorText}>{catalogError}</Text> : null}
            {!showingFavorites && loadingProvider !== draft.provider && !catalogError && modelOptions.length === 0 ? <Text style={styles.emptyText}>No models were reported by this harness.</Text> : null}
            {showingFavorites && !favoritesLoading && favoriteRows.length === 0 ? <Text style={styles.emptyText}>Star a model to keep it here.</Text> : null}
            {showingFavorites ? favoriteRows.map(({ favorite, option, profile }) => {
              const selected = favorite.provider === draft.provider && option.model === draft.model;
              return (
                <Pressable
                  key={favoriteKey(favorite)}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => chooseFavorite(favorite, option)}
                  style={({ pressed }) => [styles.modelRow, selected && styles.modelRowSelected, pressed && styles.pressed]}
                >
                  <MobileProviderIcon provider={favorite.provider} size={18} />
                  <View style={styles.modelCopy}>
                    <Text numberOfLines={1} style={styles.modelName}>{option.displayName || option.model}</Text>
                    <Text numberOfLines={1} style={styles.modelMeta}>{profile?.displayName || favorite.provider}</Text>
                  </View>
                  {selected ? <SymbolView name="checkmark" size={16} weight="bold" tintColor={colors.accent} /> : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Remove ${option.displayName || option.model} from favorites`}
                    accessibilityState={{ selected: true }}
                    hitSlop={8}
                    onPress={(event) => {
                      event.stopPropagation();
                      setFavoriteActive(favorite, false);
                    }}
                    style={styles.favoriteButton}
                  >
                    <SymbolView name="star.fill" size={17} weight="semibold" tintColor={colors.accent} />
                  </Pressable>
                </Pressable>
              );
            }) : modelOptions.map((option) => {
              const selected = option.model === draft.model;
              const favorite: RuntimeFavorite = { provider: draft.provider, model: option.model, source: "catalog" };
              const isFavorite = favoriteKeys.has(favoriteKey(favorite));
              return (
                <Pressable
                  key={option.model}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  onPress={() => chooseModel(option)}
                  style={({ pressed }) => [styles.modelRow, selected && styles.modelRowSelected, pressed && styles.pressed]}
                >
                  <View style={styles.modelCopy}>
                    <Text numberOfLines={1} style={styles.modelName}>{option.displayName || option.model}</Text>
                    {option.displayName !== option.model || option.description ? (
                      <Text numberOfLines={2} style={styles.modelMeta}>{option.description || option.model}</Text>
                    ) : null}
                  </View>
                  {selected ? <SymbolView name="checkmark" size={16} weight="bold" tintColor={colors.accent} /> : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`${isFavorite ? "Remove" : "Add"} ${option.displayName || option.model} ${isFavorite ? "from" : "to"} favorites`}
                    accessibilityState={{ selected: isFavorite }}
                    hitSlop={8}
                    onPress={(event) => {
                      event.stopPropagation();
                      setFavoriteActive(favorite, !isFavorite);
                    }}
                    style={styles.favoriteButton}
                  >
                    <SymbolView name={isFavorite ? "star.fill" : "star"} size={17} weight="semibold" tintColor={isFavorite ? colors.accent : colors.tertiary} />
                  </Pressable>
                </Pressable>
              );
            })}
          </BottomSheetScrollView>

          <View style={styles.effortFooter}>
            <Text style={styles.effortLabel}>EFFORT</Text>
            {draft.model ? (
              <MaskedView
                style={styles.effortRailFrame}
                maskElement={(
                  <View
                    style={[
                      styles.providerMask,
                      effortOverflow.left && effortOverflow.right
                        ? styles.providerMaskBoth
                        : effortOverflow.left
                          ? styles.providerMaskLeft
                          : effortOverflow.right
                            ? styles.providerMaskRight
                            : styles.providerMaskNone,
                    ]}
                  />
                )}
              >
                <ScrollView
                  horizontal
                  alwaysBounceVertical={false}
                  directionalLockEnabled
                  onContentSizeChange={(contentWidth) => {
                    effortRailMetricsRef.current.contentWidth = contentWidth;
                    refreshEffortOverflow();
                  }}
                  onLayout={(event) => {
                    effortRailMetricsRef.current.viewportWidth = event.nativeEvent.layout.width;
                    refreshEffortOverflow();
                  }}
                  onScroll={(event) => {
                    effortRailMetricsRef.current.offsetX = event.nativeEvent.contentOffset.x;
                    refreshEffortOverflow();
                  }}
                  scrollEventThrottle={16}
                  showsHorizontalScrollIndicator={false}
                  showsVerticalScrollIndicator={false}
                  style={styles.effortScroller}
                  contentContainerStyle={styles.effortRail}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Use provider default effort"
                    accessibilityState={{ selected: !draft.effort }}
                    onPress={() => chooseEffort(null)}
                    style={({ pressed }) => [styles.effortChip, !draft.effort && styles.effortChipSelected, pressed && styles.pressed]}
                  >
                    <Text style={[styles.effortText, !draft.effort && styles.effortTextSelected]}>Default</Text>
                  </Pressable>
                  {effortLevels.map((level) => {
                    const selected = draft.effort === level;
                    return (
                      <Pressable
                        key={level}
                        accessibilityRole="button"
                        accessibilityLabel={`${mobileEffortLabel(level)} effort`}
                        accessibilityState={{ selected }}
                        onPress={() => chooseEffort(level)}
                        style={({ pressed }) => [styles.effortChip, selected && styles.effortChipSelected, pressed && styles.pressed]}
                      >
                        <Text style={[styles.effortText, selected && styles.effortTextSelected]}>{mobileEffortLabel(level)}</Text>
                      </Pressable>
                    );
                  })}
                  {effortLevels.length === 0 ? <Text style={styles.effortHint}>Provider controlled</Text> : null}
                </ScrollView>
              </MaskedView>
            ) : <Text style={styles.effortHint}>Choose a model</Text>}
          </View>
        </BottomSheetView>
      </BottomSheet>
    </>
  );
}

const styles = StyleSheet.create({
  trigger: { flex: 1, flexShrink: 1, minWidth: 0, height: 38, borderRadius: 19, paddingHorizontal: 9, flexDirection: "row", alignItems: "center", gap: 6 },
  triggerText: { flex: 1, minWidth: 0, color: colors.secondary, fontSize: 13, fontWeight: "600" },
  disabled: { opacity: 0.38 },
  pressed: { opacity: 0.58 },
  sheet: { flex: 1, paddingHorizontal: 14 },
  sheetBackground: { backgroundColor: colors.elevated },
  sectionLabel: { color: colors.tertiary, fontSize: 11, fontWeight: "800", letterSpacing: 1.1, marginTop: 10, marginBottom: 8, marginLeft: 5 },
  providerRailFrame: { height: 46, position: "relative", overflow: "hidden" },
  providerScroller: { flex: 1, overflow: "hidden" },
  providerRail: { height: 46, gap: 8, paddingHorizontal: 2, alignItems: "center" },
  providerMask: { flex: 1 },
  providerMaskNone: { backgroundColor: "black" },
  providerMaskLeft: { experimental_backgroundImage: "linear-gradient(to right, transparent 0%, black 10%, black 100%)" },
  providerMaskRight: { experimental_backgroundImage: "linear-gradient(to right, black 0%, black 90%, transparent 100%)" },
  providerMaskBoth: { experimental_backgroundImage: "linear-gradient(to right, transparent 0%, black 10%, black 90%, transparent 100%)" },
  providerChip: { height: 38, borderRadius: 19, paddingHorizontal: 13, flexDirection: "row", alignItems: "center", gap: 7, backgroundColor: colors.elevatedSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  providerChipSelected: { backgroundColor: "rgba(79,143,247,0.20)", borderColor: "rgba(120,169,255,0.46)" },
  providerText: { color: colors.secondary, fontSize: 14, fontWeight: "600" },
  providerTextSelected: { color: colors.text },
  modelList: { flex: 1, minHeight: 0 },
  modelListContent: { gap: 2, paddingBottom: 8 },
  modelRow: { minHeight: 52, borderRadius: 15, paddingHorizontal: 13, paddingVertical: 8, flexDirection: "row", alignItems: "center", gap: 10 },
  modelRowSelected: { backgroundColor: "rgba(79,143,247,0.16)" },
  modelCopy: { flex: 1, minWidth: 0 },
  modelName: { color: colors.text, fontSize: 15, fontWeight: "600" },
  modelMeta: { color: colors.tertiary, fontSize: 11, lineHeight: 15, marginTop: 3 },
  favoriteButton: { width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center" },
  loadingRow: { minHeight: 90, alignItems: "center", justifyContent: "center", flexDirection: "row", gap: 9 },
  loadingText: { color: colors.secondary, fontSize: 14 },
  errorText: { color: colors.danger, fontSize: 13, lineHeight: 18, padding: 12 },
  emptyText: { color: colors.secondary, fontSize: 13, textAlign: "center", paddingVertical: 34 },
  effortFooter: { flexShrink: 0, minHeight: 70, paddingTop: 9 },
  effortLabel: { color: colors.tertiary, fontSize: 11, fontWeight: "800", letterSpacing: 1.1, marginBottom: 7, marginLeft: 5 },
  effortRailFrame: { height: 38, position: "relative", overflow: "hidden" },
  effortScroller: { flex: 1, overflow: "hidden" },
  effortRail: { minHeight: 38, gap: 7, paddingHorizontal: 2, paddingRight: 12, alignItems: "center" },
  effortChip: { height: 34, minWidth: 64, borderRadius: 17, paddingHorizontal: 12, alignItems: "center", justifyContent: "center", backgroundColor: colors.elevatedSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border },
  effortChipSelected: { backgroundColor: "rgba(79,143,247,0.20)", borderColor: "rgba(120,169,255,0.46)" },
  effortText: { color: colors.secondary, fontSize: 13, fontWeight: "600" },
  effortTextSelected: { color: colors.text },
  effortHint: { color: colors.tertiary, fontSize: 12, marginLeft: 4 },
});
