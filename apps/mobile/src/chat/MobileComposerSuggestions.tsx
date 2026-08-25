import * as Haptics from "expo-haptics";
import { SymbolView } from "expo-symbols";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { GlassSurface } from "../components/GlassSurface";
import { colors } from "../theme";
import type {
  AgentDefinition,
  ChatProvider,
  ProviderCommandCatalog,
  ProviderCommandOption,
  ProviderProfile,
} from "../types";
import type { MaxxHostClient } from "../connection/MaxxHostClient";
import {
  applyComposerSuggestion,
  composerTokenAt,
  filterAgents,
  filterCommands,
  withMaxxCommands,
  type ComposerSelection,
  type ComposerSuggestion,
} from "./composerSuggestions";

export function useMobileComposerSuggestions({
  client,
  provider,
  profiles,
  workingDirectory,
  agents,
  text,
  selection,
  enabled,
}: {
  client: MaxxHostClient | null;
  provider: ChatProvider;
  profiles: readonly ProviderProfile[];
  workingDirectory: string;
  agents: readonly AgentDefinition[];
  text: string;
  selection: ComposerSelection;
  enabled: boolean;
}) {
  const token = useMemo(
    () => enabled ? composerTokenAt(text, selection) : null,
    [enabled, selection, text],
  );
  const [catalog, setCatalog] = useState<ProviderCommandCatalog | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dismissedContext, setDismissedContext] = useState<string | null>(null);
  const requestSequence = useRef(0);
  const profileID = profiles.find((profile) => profile.provider === provider && profile.isEnabled)?.id
    || profiles.find((profile) => profile.provider === provider)?.id
    || null;
  const contextKey = `${provider}:${profileID ?? "default"}:${workingDirectory}`;

  useEffect(() => {
    requestSequence.current += 1;
    setCatalog(null);
    setLoading(false);
    setError(null);
    setDismissedContext(null);
  }, [contextKey]);

  const loadCatalog = useCallback(() => {
    if (!client || loading) return;
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    void client.request<ProviderCommandCatalog>("list_provider_commands", {
      provider,
      profileId: profileID,
      workingDirectory,
    }).then((result) => {
      if (requestSequence.current !== sequence) return;
      setCatalog(result);
      setError(result.error ?? null);
    }).catch((cause) => {
      if (requestSequence.current !== sequence) return;
      setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (requestSequence.current === sequence) setLoading(false);
    });
  }, [client, loading, profileID, provider, workingDirectory]);

  useEffect(() => {
    if (token?.kind === "command" && !catalog && !loading && !error) loadCatalog();
  }, [catalog, error, loadCatalog, loading, token?.kind]);

  const suggestions = useMemo<ComposerSuggestion[]>(() => {
    if (!token) return [];
    if (token.kind === "agent") {
      return filterAgents(agents, token.query).map((agent) => ({ kind: "agent", agent }));
    }
    return filterCommands(withMaxxCommands(catalog?.items ?? [], provider), token.query)
      .map((command) => ({ kind: "command", command }));
  }, [agents, catalog?.items, provider, token]);

  const complete = useCallback((suggestion: ComposerSuggestion) => {
    if (!token) return null;
    void Haptics.selectionAsync();
    const result = applyComposerSuggestion(text, token, suggestion);
    setDismissedContext(`${result.text}:${result.selection.start}:${result.selection.end}`);
    return result;
  }, [text, token]);

  const currentContext = `${text}:${selection.start}:${selection.end}`;

  return {
    open: Boolean(token) && dismissedContext !== currentContext,
    mode: token?.kind ?? "command",
    suggestions,
    loading: token?.kind === "command" && loading,
    error: token?.kind === "command" ? error : null,
    complete,
    retry: loadCatalog,
  };
}

export function MobileComposerSuggestions({
  mode,
  provider,
  suggestions,
  loading,
  error,
  maxHeight,
  onChoose,
  onRetry,
}: {
  mode: "command" | "agent";
  provider: ChatProvider;
  suggestions: ComposerSuggestion[];
  loading: boolean;
  error: string | null;
  maxHeight: number;
  onChoose: (suggestion: ComposerSuggestion) => void;
  onRetry: () => void;
}) {
  return (
    <GlassSurface
      accessibilityRole="menu"
      accessibilityLabel={mode === "agent" ? "Saved agents" : "Commands and skills"}
      tintColor="rgba(30,34,41,0.58)"
      style={[styles.panel, { maxHeight }]}
      fallbackStyle={styles.panelFallback}
    >
      <View style={styles.header}>
        <Text style={styles.headerTitle}>{mode === "agent" ? "Agents" : "Commands & skills"}</Text>
        <Text style={styles.headerMeta}>{mode === "agent" ? `${suggestions.length}` : providerName(provider)}</Text>
      </View>
      <ScrollView
        bounces={false}
        keyboardShouldPersistTaps="always"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={styles.list}
      >
        {loading && suggestions.length === 0 ? (
          <View style={styles.messageRow}>
            <ActivityIndicator color={colors.secondary} />
            <Text style={styles.messageText}>Loading commands…</Text>
          </View>
        ) : null}
        {!loading && suggestions.length === 0 ? (
          <View style={styles.messageRow}>
            <Text style={styles.messageText}>No matching {mode === "agent" ? "agents" : "commands"}</Text>
          </View>
        ) : null}
        {suggestions.map((suggestion) => (
          <SuggestionRow
            key={suggestion.kind === "agent" ? `agent:${suggestion.agent.id}` : `command:${suggestion.command.id}`}
            suggestion={suggestion}
            onPress={() => onChoose(suggestion)}
          />
        ))}
        {error ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Retry loading provider commands"
            onPress={onRetry}
            style={({ pressed }) => [styles.errorRow, pressed && styles.rowPressed]}
          >
            <SymbolView name="arrow.clockwise" size={16} tintColor={colors.danger} />
            <Text numberOfLines={1} style={styles.errorText}>Provider catalog unavailable · Tap to retry</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </GlassSurface>
  );
}

function SuggestionRow({ suggestion, onPress }: { suggestion: ComposerSuggestion; onPress: () => void }) {
  if (suggestion.kind === "agent") {
    const agent = suggestion.agent;
    return (
      <Pressable
        accessibilityRole="menuitem"
        accessibilityLabel={`Mention ${agent.name}`}
        onPress={onPress}
        style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
      >
        <View style={[styles.agentAvatar, { backgroundColor: agent.colorHex || colors.accentStrong }]}>
          <Text style={styles.agentAvatarText}>{agent.emoji || agent.name.trim().charAt(0).toUpperCase() || "A"}</Text>
        </View>
        <View style={styles.copy}>
          <Text numberOfLines={1} style={styles.title}>{agent.name}</Text>
          <Text numberOfLines={1} style={styles.subtitle}>{providerName(agent.provider)}{agent.model && agent.model !== "default" ? ` · ${agent.model}` : ""}</Text>
        </View>
        <Text style={styles.kind}>Agent</Text>
      </Pressable>
    );
  }
  const command = suggestion.command;
  return (
    <Pressable
      accessibilityRole="menuitem"
      accessibilityLabel={`${command.displayName || command.invocation}, ${command.kind}`}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
    >
      <View style={[styles.commandIcon, command.kind === "skill" && styles.highlightIcon]}>
        {command.kind === "skill" ? (
          <SymbolView name="sparkles" size={17} tintColor={colors.accent} />
        ) : command.invocation === "/chat" ? (
          <SymbolView name="bubble.left" size={17} tintColor={colors.accent} />
        ) : (
          <Text style={styles.slashIcon}>/</Text>
        )}
      </View>
      <View style={styles.copy}>
        <Text numberOfLines={1} style={styles.title}>{command.displayName || command.invocation}</Text>
        <Text numberOfLines={1} style={styles.subtitle}>{command.description || command.argumentHint || command.invocation}</Text>
      </View>
      <Text numberOfLines={1} style={styles.kind}>{command.scope || titleCase(command.kind)}</Text>
    </Pressable>
  );
}

function providerName(provider: ChatProvider) {
  if (provider === "openclaw") return "OpenClaw";
  if (provider === "opencode") return "OpenCode";
  if (provider === "omp") return "OMP";
  return titleCase(provider);
}

function titleCase(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

const styles = StyleSheet.create({
  panel: { borderRadius: 22, overflow: "hidden", borderWidth: StyleSheet.hairlineWidth, borderColor: colors.borderStrong },
  panelFallback: { backgroundColor: "rgba(32,35,41,0.97)" },
  header: { height: 37, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", justifyContent: "space-between", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
  headerTitle: { color: colors.secondary, fontSize: 11, fontWeight: "800", letterSpacing: 0.7, textTransform: "uppercase" },
  headerMeta: { color: colors.tertiary, fontSize: 11, fontWeight: "600" },
  list: { padding: 5 },
  row: { minHeight: 58, borderRadius: 16, paddingHorizontal: 9, paddingVertical: 7, flexDirection: "row", alignItems: "center", gap: 10 },
  rowPressed: { backgroundColor: "rgba(255,255,255,0.09)" },
  commandIcon: { width: 34, height: 34, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(255,255,255,0.07)" },
  highlightIcon: { backgroundColor: "rgba(79,143,247,0.16)" },
  slashIcon: { color: colors.secondary, fontSize: 21, fontWeight: "700", marginTop: -2 },
  agentAvatar: { width: 34, height: 34, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  agentAvatarText: { color: "white", fontSize: 16, fontWeight: "800" },
  copy: { flex: 1, minWidth: 0 },
  title: { color: colors.text, fontSize: 15, fontWeight: "600" },
  subtitle: { color: colors.secondary, fontSize: 12, marginTop: 2 },
  kind: { color: colors.tertiary, fontSize: 11, maxWidth: 82 },
  messageRow: { minHeight: 58, paddingHorizontal: 12, flexDirection: "row", alignItems: "center", gap: 10 },
  messageText: { color: colors.secondary, fontSize: 14 },
  errorRow: { minHeight: 42, borderRadius: 13, paddingHorizontal: 11, flexDirection: "row", alignItems: "center", gap: 8 },
  errorText: { flex: 1, color: colors.danger, fontSize: 12 },
});
