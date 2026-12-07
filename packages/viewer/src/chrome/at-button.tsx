import type { TabId, Up } from "@mirror/protocol";
import type { GatewayConnectionState } from "../ws";

interface AtButtonProps {
  tab: TabId | null;
  connection: GatewayConnectionState;
  viewerId: string | null;
  driverId: string | null;
  send(message: Extract<Up, { t: "text" }>): void;
}

export function AtButton({ tab, connection, viewerId, driverId, send }: AtButtonProps) {
  const enabled = tab !== null && connection === "open" && viewerId !== null && viewerId === driverId;
  return (
    <button
      type="button"
      aria-label="Insert @ in remote page"
      title="Insert @ in remote page"
      disabled={!enabled}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        if (enabled && tab !== null) send({ t: "text", tab, insert: "@" });
      }}
    >
      @
    </button>
  );
}
