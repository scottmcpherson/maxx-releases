import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useConnection } from "../connection/ConnectionProvider";

export function WorkspaceSaveNotice() {
  const { client } = useConnection();
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setError(null);
    if (!client) return;
    let disposed = false;
    let receivedEvent = false;
    const unsubscribe = client.onEvent((event) => {
      if (!disposed && event.event === "workspace://persistence") {
        receivedEvent = true;
        setError((event.payload as { error: string | null }).error);
      }
    });
    void client.request<{ error: string | null }>("workspace_persistence_status")
      .then((status) => { if (!disposed && !receivedEvent) setError(status.error); }).catch(() => {});
    return () => { disposed = true; unsubscribe(); };
  }, [client]);
  if (!error) return null;
  return <View accessibilityRole="alert" style={{ backgroundColor: "#8b2020", padding: 12 }}>
    <Text style={{ color: "white" }}>Unsaved changes on your Mac. {error}</Text>
    <Pressable accessibilityRole="button" onPress={() => {
      void client?.request("save_workspace").catch(() => {});
    }}><Text style={{ color: "white", textDecorationLine: "underline", paddingTop: 8 }}>Retry save</Text></Pressable>
  </View>;
}
