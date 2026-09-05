import * as Device from "expo-device";
import { AppState } from "react-native";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  AgentDelegationUpdatedEnvelope,
  ChatThread,
  PromptAdmission,
  RuntimeEventEnvelope,
  ThreadReadStateEnvelope,
  ThreadReconciliation,
  TurnFinishedEnvelope,
  WorkspaceDocument,
} from "../types";
import { MaxxHostClient } from "./MaxxHostClient";
import type { MaxxMobilePairingPayload } from "./pairingPayload";
import { MOBILE_REQUIRED_CAPABILITIES, parseEndpoint } from "./pairingPayload";
import {
  automaticReconnectDelay,
  shouldAutomaticallyReconnect,
  shouldShowReconnectProgress,
  type ReconnectReason,
} from "./reconnectPolicy";
import {
  clearSavedConnection,
  deviceID,
  loadSavedConnection,
  saveConnection,
  type SavedHostProfile,
} from "./secureStore";
import {
  MobileThreadPresentationStore,
  threadPresentationKey,
} from "./threadPresentationStore";
import {
  applyThreadAttentionState,
  applyThreadReadState,
} from "../chat/sidebarAttention";

export type ConnectionState =
  | { status: "loading" }
  | { status: "unpaired" }
  | { status: "connecting"; profile?: SavedHostProfile }
  | { status: "connected"; profile: SavedHostProfile }
  | { status: "disconnected"; profile: SavedHostProfile; error: string; automaticRetry: boolean };

type ConnectionContextValue = {
  state: ConnectionState;
  workspace: WorkspaceDocument | null;
  client: MaxxHostClient | null;
  pair: (payload: MaxxMobilePairingPayload) => Promise<void>;
  pairManually: (address: string, code: string) => Promise<void>;
  reconnect: () => Promise<void>;
  forget: () => Promise<void>;
  refreshWorkspace: () => Promise<void>;
  hydrateThread: (projectID: string, threadID: string) => Promise<ChatThread>;
  markThreadRead: (projectID: string, threadID: string, observedRevision: number) => Promise<void>;
  applyPromptAdmission: (projectID: string, threadID: string, admission: PromptAdmission) => void;
  threadStore: MobileThreadPresentationStore;
};

const ConnectionContext = createContext<ConnectionContextValue | null>(null);

export function ConnectionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ConnectionState>({ status: "loading" });
  const [workspace, setWorkspace] = useState<WorkspaceDocument | null>(null);
  const [client, setClient] = useState<MaxxHostClient | null>(null);
  const clientRef = useRef<MaxxHostClient | null>(null);
  const reconnectingRef = useRef(false);
  const connectionGeneration = useRef(0);
  const allowReconnect = useRef(true);
  const storageQueue = useRef<Promise<void>>(Promise.resolve());
  const reconnectAttemptRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const pendingHydrationsRef = useRef(new Map<string, Promise<ChatThread>>());
  const initializedLiveTurnsRef = useRef(new Set<string>());
  const [threadStore] = useState(() => new MobileThreadPresentationStore());

  const installClient = useCallback(async (nextClient: MaxxHostClient, profile: SavedHostProfile) => {
    clientRef.current?.close();
    if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = null;
    for (const timer of reconcileTimersRef.current.values()) clearTimeout(timer);
    reconcileTimersRef.current.clear();
    pendingHydrationsRef.current.clear();
    threadStore.clear();
    clientRef.current = nextClient;
    setClient(nextClient);
    setState({ status: "connected", profile });
    initializedLiveTurnsRef.current.clear();
    const refresh = async () => {
      try {
        const next = await nextClient.request<WorkspaceDocument>("workspace_catalog");
        if (clientRef.current === nextClient) {
          setWorkspace(next);
        }
      } catch (error) {
        if (clientRef.current === nextClient) {
          setState({
            status: "disconnected",
            profile,
            error: errorMessage(error),
            automaticRetry: shouldAutomaticallyReconnect(error),
          });
        }
      }
    };
    const scheduleRefresh = (delay: number, replacePending = false) => {
      if (refreshTimerRef.current) {
        if (!replacePending) return;
        clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void refresh();
      }, delay);
    };
    const reconcileThread = async (projectID: string, threadID: string) => {
      try {
        const next = await nextClient.request<ThreadReconciliation>("thread_reconciliation", {
          projectId: projectID,
          threadId: threadID,
        });
        if (clientRef.current === nextClient) threadStore.reconcile(projectID, threadID, next);
      } catch {
        // A later terminal/catalog event will retry scoped reconciliation.
      }
    };
    const scheduleReconciliation = (
      projectID: string,
      threadID: string,
      delay: number,
      replacePending = false,
    ) => {
      const key = threadPresentationKey(projectID, threadID);
      const current = reconcileTimersRef.current.get(key);
      if (current) {
        if (!replacePending) return;
        clearTimeout(current);
      }
      const timer = setTimeout(() => {
        reconcileTimersRef.current.delete(key);
        void reconcileThread(projectID, threadID);
      }, delay);
      reconcileTimersRef.current.set(key, timer);
    };
    nextClient.onEvent((event) => {
      if (clientRef.current !== nextClient) return;
      if (event.event === "voice://event") return;
      if (event.event === "workspace://catalog-changed") {
        scheduleRefresh(0, true);
        return;
      }
      if (event.event === "thread://read-state-changed") {
        const envelope = event.payload as ThreadReadStateEnvelope;
        if (envelope?.projectID && envelope.threadID) {
          setWorkspace((current) => applyThreadReadState(current, envelope));
        }
        return;
      }
      if (event.event === "runtime://event") {
        const envelope = event.payload as RuntimeEventEnvelope;
        if (!envelope?.projectID || !envelope.threadID || !envelope.event?.id) return;
        threadStore.enqueue(envelope);
        if (!threadStore.isLoaded(envelope.projectID, envelope.threadID)) return;
        const turnKey = `${envelope.projectID}:${envelope.threadID}:${envelope.event.turnID}`;
        const isNewTurn = !initializedLiveTurnsRef.current.has(turnKey);
        if (isNewTurn) initializedLiveTurnsRef.current.add(turnKey);
        const needsInteractionSnapshot = envelope.event.kind === "request.approval"
          || envelope.event.kind === "request.user-input";
        if (isNewTurn || needsInteractionSnapshot) {
          scheduleReconciliation(envelope.projectID, envelope.threadID, 80);
        }
        return;
      }
      if (event.event === "delegation://updated") {
        const envelope = event.payload as AgentDelegationUpdatedEnvelope;
        if (!envelope?.projectID || !envelope.parentThreadID || !envelope.delegation?.id) return;
        threadStore.applyDelegation(
          envelope.projectID,
          envelope.parentThreadID,
          envelope.delegation,
        );
        setWorkspace((current) => applyDelegationUpdate(current, envelope));
        return;
      }
      if (event.event === "turn://finished") {
        const envelope = event.payload as TurnFinishedEnvelope;
        if (envelope?.projectID && envelope.attentionThreadID
          && typeof envelope.attentionRevision === "number") {
          setWorkspace((current) => applyThreadAttentionState(
            current,
            envelope.projectID,
            envelope.attentionThreadID!,
            envelope.attentionRevision!,
          ));
        }
        if (envelope?.projectID && envelope.threadID && envelope.turnID) {
          initializedLiveTurnsRef.current.delete(`${envelope.projectID}:${envelope.threadID}:${envelope.turnID}`);
        }
        threadStore.flush();
        if (envelope?.projectID && envelope.threadID
          && threadStore.isLoaded(envelope.projectID, envelope.threadID)) {
          scheduleReconciliation(envelope.projectID, envelope.threadID, 0, true);
        }
        scheduleRefresh(0, true);
        return;
      }
      scheduleRefresh(120, true);
    });
    nextClient.onClose((error) => {
      if (clientRef.current !== nextClient) return;
      clientRef.current = null;
      setClient(null);
      const reason = error || new Error("Connection lost.");
      setState({
        status: "disconnected",
        profile,
        error: errorMessage(reason),
        automaticRetry: shouldAutomaticallyReconnect(reason),
      });
    });
    await refresh();
  }, [threadStore]);

  const connectSaved = useCallback(async (
    profile: SavedHostProfile,
    credential: string,
    reason: ReconnectReason,
  ) => {
    if (reconnectingRef.current || !allowReconnect.current) return;
    reconnectingRef.current = true;
    const generation = ++connectionGeneration.current;
    if (shouldShowReconnectProgress(reason)) {
      setState({ status: "connecting", profile });
    }
    try {
      const identity = await deviceID();
      const result = await MaxxHostClient.reconnect({
        address: profile.address,
        credential,
        clientId: identity,
        clientName: Device.deviceName || "iPhone",
      });
      if (generation !== connectionGeneration.current) { result.client.close(); return; }
      if (result.hostId !== profile.hostId) {
        result.client.close();
        throw new Error("The saved address now belongs to a different Maxx host.");
      }
      if (!MOBILE_REQUIRED_CAPABILITIES.every((capability) => result.capabilities.includes(capability))) {
        result.client.close();
        throw new Error("This device no longer has Maxx Mobile access. Pair it again from your Mac.");
      }
      await installClient(result.client, { ...profile, hostName: result.hostName });
    } catch (error) {
      if (generation !== connectionGeneration.current) return;
      setClient(null);
      setState({
        status: "disconnected",
        profile,
        error: errorMessage(error),
        automaticRetry: shouldAutomaticallyReconnect(error),
      });
    } finally {
      if (generation === connectionGeneration.current) reconnectingRef.current = false;
    }
  }, [installClient]);

  useEffect(() => {
    let cancelled = false;
    const generation = connectionGeneration.current;
    void loadSavedConnection().then((saved) => {
      if (cancelled || generation !== connectionGeneration.current) return;
      if (!saved) {
        setState({ status: "unpaired" });
        return;
      }
      void connectSaved(saved.profile, saved.credential, "startup");
    });
    return () => {
      cancelled = true;
      connectionGeneration.current += 1;
      reconnectingRef.current = false;
      const previous = clientRef.current;
      clientRef.current = null;
      previous?.close();
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      for (const timer of reconcileTimersRef.current.values()) clearTimeout(timer);
      reconcileTimersRef.current.clear();
    };
  }, [connectSaved]);

  useEffect(() => {
    if (state.status === "connected" || state.status === "unpaired") {
      reconnectAttemptRef.current = 0;
    }
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    if (state.status !== "disconnected" || !state.automaticRetry || AppState.currentState !== "active") return;

    const delay = automaticReconnectDelay(reconnectAttemptRef.current);
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      reconnectAttemptRef.current += 1;
      if (AppState.currentState !== "active") return;
      const generation = connectionGeneration.current;
      void loadSavedConnection().then((saved) => {
        if (saved && generation === connectionGeneration.current) void connectSaved(saved.profile, saved.credential, "automatic");
      });
    }, delay);

    return () => {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    };
  }, [connectSaved, state]);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next !== "active") {
        if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
        return;
      }
      if (state.status !== "disconnected" || !state.automaticRetry) return;
      reconnectAttemptRef.current = 0;
      const generation = connectionGeneration.current;
      void loadSavedConnection().then((saved) => {
        if (saved && generation === connectionGeneration.current) void connectSaved(saved.profile, saved.credential, "automatic");
      });
    });
    return () => subscription.remove();
  }, [connectSaved, state]);

  const pairAt = useCallback(async (
    address: string,
    code: string,
    expectedHostId?: string,
    advertisedName?: string,
  ) => {
    const endpoint = parseEndpoint(address);
    allowReconnect.current = true;
    const generation = ++connectionGeneration.current;
    reconnectingRef.current = false;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    const previous = clientRef.current;
    clientRef.current = null;
    previous?.close();
    setClient(null);
    setState({ status: "connecting" });
    try {
      const identity = await deviceID();
      const result = await MaxxHostClient.pair({
        address: endpoint.address,
        code,
        clientId: identity,
        clientName: Device.deviceName || "iPhone",
      });
      if (generation !== connectionGeneration.current) { result.client.close(); return; }
      if (expectedHostId && result.hostId !== expectedHostId) {
        result.client.close();
        throw new Error("The Maxx host identity did not match the pairing QR code.");
      }
      if (!MOBILE_REQUIRED_CAPABILITIES.every((capability) => result.capabilities.includes(capability))) {
        result.client.close();
        throw new Error("This pairing code does not grant Maxx Mobile access. Generate a Mobile code on your Mac.");
      }
      if (!result.credential) throw new Error("The device credential was not created.");
      const profile: SavedHostProfile = {
        hostId: result.hostId,
        hostName: result.hostName || advertisedName || "Maxx",
        address: endpoint.address,
        capabilities: result.capabilities,
        pairedAt: Math.floor(Date.now() / 1000),
      };
      const credential = result.credential;
      const write = storageQueue.current.catch(() => {}).then(async () => {
        if (generation === connectionGeneration.current) await saveConnection(profile, credential);
      });
      storageQueue.current = write;
      try { await write; } catch (error) { result.client.close(); throw error; }
      if (generation !== connectionGeneration.current) { result.client.close(); return; }
      await installClient(result.client, profile);
    } catch (error) {
      if (generation !== connectionGeneration.current) return;
      setWorkspace(null);
      setState({ status: "unpaired" });
      throw error;
    }
  }, [installClient]);

  const pair = useCallback((payload: MaxxMobilePairingPayload) => pairAt(
    payload.host.address,
    payload.pairing.code,
    payload.host.id,
    payload.host.name,
  ), [pairAt]);

  const pairManually = useCallback((address: string, code: string) => pairAt(address, code), [pairAt]);

  const reconnect = useCallback(async () => {
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    const generation = connectionGeneration.current;
    const saved = await loadSavedConnection();
    if (generation !== connectionGeneration.current) return;
    if (!saved) {
      setState({ status: "unpaired" });
      return;
    }
    await connectSaved(saved.profile, saved.credential, "manual");
  }, [connectSaved]);

  const forget = useCallback(async () => {
    allowReconnect.current = false;
    const generation = ++connectionGeneration.current;
    reconnectingRef.current = false;
    reconnectAttemptRef.current = 0;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    const current = clientRef.current;
    clientRef.current = null;
    setClient(null);
    setWorkspace(null);
    threadStore.clear();
    setState({ status: "unpaired" });
    const clear = storageQueue.current.catch(() => {}).then(clearSavedConnection);
    storageQueue.current = clear;
    if (current) {
      try {
        await current.request("host_forget_peer");
      } catch {
        // Local credentials are still removed if the host is unavailable.
      }
      current.close();
    }
    await clear;
    if (generation === connectionGeneration.current) setState({ status: "unpaired" });
  }, [threadStore]);

  const refreshWorkspace = useCallback(async () => {
    const current = clientRef.current;
    if (!current) throw new Error("Maxx is disconnected.");
    const next = await current.request<WorkspaceDocument>("workspace_catalog");
    if (clientRef.current === current) setWorkspace(next);
  }, []);

  const hydrateThread = useCallback(async (projectID: string, threadID: string) => {
    const loaded = threadStore.get(projectID, threadID)?.thread;
    if (loaded) return loaded;
    const key = threadPresentationKey(projectID, threadID);
    const pending = pendingHydrationsRef.current.get(key);
    if (pending) return await pending;
    const current = clientRef.current;
    if (!current) throw new Error("Maxx is disconnected.");
    threadStore.open(projectID, threadID);
    const hydration = current.request<ChatThread>("thread_snapshot", {
      projectId: projectID,
      threadId: threadID,
    }).then((snapshot) => {
      if (clientRef.current === current) threadStore.install(projectID, snapshot);
      return snapshot;
    }).finally(() => {
      pendingHydrationsRef.current.delete(key);
    });
    pendingHydrationsRef.current.set(key, hydration);
    return await hydration;
  }, [threadStore]);

  const applyPromptAdmission = useCallback((
    projectID: string,
    threadID: string,
    admission: PromptAdmission,
  ) => {
    threadStore.applyAdmission(projectID, threadID, admission);
  }, [threadStore]);

  const markThreadRead = useCallback(async (
    projectID: string,
    threadID: string,
    observedRevision: number,
  ) => {
    const current = clientRef.current;
    if (!current || observedRevision <= 0) return;
    const readState = await current.request<ThreadReadStateEnvelope>("mark_thread_read", {
      projectId: projectID,
      threadId: threadID,
      observedRevision,
    });
    if (clientRef.current === current) {
      setWorkspace((workspace) => applyThreadReadState(workspace, readState));
    }
  }, []);

  const value = useMemo<ConnectionContextValue>(() => ({
    state,
    workspace,
    client,
    pair,
    pairManually,
    reconnect,
    forget,
    refreshWorkspace,
    hydrateThread,
    markThreadRead,
    applyPromptAdmission,
    threadStore,
  }), [applyPromptAdmission, client, forget, hydrateThread, markThreadRead, pair, pairManually, reconnect, refreshWorkspace, state, threadStore, workspace]);

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

export function useThreadPresentation(projectID: string, threadID: string) {
  const { client, hydrateThread, threadStore } = useConnection();
  const subscribe = useCallback(
    (listener: () => void) => threadStore.subscribe(projectID, threadID, listener),
    [projectID, threadID, threadStore],
  );
  const getSnapshot = useCallback(
    () => threadStore.get(projectID, threadID),
    [projectID, threadID, threadStore],
  );
  const presentation = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    if (client) void hydrateThread(projectID, threadID).catch(() => undefined);
  }, [client, hydrateThread, projectID, threadID]);
  return presentation;
}

export function useConnection() {
  const value = useContext(ConnectionContext);
  if (!value) throw new Error("useConnection must be used inside ConnectionProvider.");
  return value;
}

function errorMessage(error: unknown) {
  return error instanceof Error && error.message ? error.message : String(error);
}

function applyDelegationUpdate(
  workspace: WorkspaceDocument | null,
  envelope: AgentDelegationUpdatedEnvelope,
) {
  if (!workspace) return workspace;
  return {
    ...workspace,
    projects: workspace.projects.map((project) => project.id !== envelope.projectID ? project : {
      ...project,
      threads: project.threads.map((thread) => {
        if (thread.id !== envelope.parentThreadID) return thread;
        const delegations = thread.delegations ?? [];
        const existing = delegations.findIndex((candidate) => candidate.id === envelope.delegation.id);
        return {
          ...thread,
          delegations: existing < 0
            ? [...delegations, envelope.delegation]
            : delegations.map((candidate, index) => index === existing ? envelope.delegation : candidate),
          updatedAt: Math.max(thread.updatedAt, envelope.delegation.updatedAt),
        };
      }),
    }),
  };
}
