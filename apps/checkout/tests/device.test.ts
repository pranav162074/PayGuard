import { describe, expect, it } from "vitest";

import { deviceId } from "../src/api.js";

function memory(): Pick<Storage, "getItem" | "setItem"> & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

describe("the device id", () => {
  it("is random, kept, and replaced if tampered with", () => {
    const store = memory();
    const first = deviceId(store);
    expect(first).toMatch(/^[a-f0-9]{32}$/);
    expect(deviceId(store)).toBe(first);
    expect(deviceId(memory())).not.toBe(first);
    store.data.set("payguard_device", "<script>");
    expect(deviceId(store)).not.toBe("<script>");
  });

  it("is absent without storage, or when storage refuses", () => {
    expect(deviceId(null)).toBeNull();
    const refusing = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => undefined,
    };
    expect(deviceId(refusing)).toBeNull();
  });
});
