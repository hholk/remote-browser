// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { AtButton } from "./at-button";

describe("@ button", () => {
  it("inserts @ for a connected driver and keeps pointer focus in the remote page", () => {
    const send = vi.fn();
    const button = AtButton({ tab: "T1", connection: "open", viewerId: "me", driverId: "me", send });
    expect(button.props.disabled).toBe(false);
    expect(button.props["aria-label"]).toBe("Insert @ in remote page");
    expect(button.props.title).toBe("Insert @ in remote page");
    const event = { preventDefault: vi.fn() };
    button.props.onPointerDown(event);
    expect(event.preventDefault).toHaveBeenCalledOnce();
    button.props.onClick();
    expect(send).toHaveBeenCalledExactlyOnceWith({ t: "text", tab: "T1", insert: "@" });
  });

  it.each([
    { tab: null, connection: "open", viewerId: "me", driverId: "me" },
    { tab: "T1", connection: "closed", viewerId: "me", driverId: "me" },
    { tab: "T1", connection: "open", viewerId: "me", driverId: "other" },
    { tab: "T1", connection: "open", viewerId: null, driverId: null },
  ] as const)("does not send without an active connected driver", (state) => {
    const send = vi.fn();
    const button = AtButton({ ...state, send });
    expect(button.props.disabled).toBe(true);
    button.props.onClick();
    expect(send).not.toHaveBeenCalled();
  });
});
