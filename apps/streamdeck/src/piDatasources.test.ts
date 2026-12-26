import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { sendToPropertyInspector, accountsListMock, activeSlugMock, groupsMock } = vi.hoisted(() => ({
  groupsMock: vi.fn(),
  sendToPropertyInspector: vi.fn(async () => undefined),
  accountsListMock: vi.fn(),
  activeSlugMock: vi.fn(),
}));

vi.mock("@elgato/streamdeck", () => ({
  default: {
    ui: {
      sendToPropertyInspector,
    },
  },
}));

// Mocks the barrel, not the module: piDatasources reaches core through
// `@siesta/core`, so that is the specifier Vitest has to intercept. The factory
// only needs the symbols the module under test, and accountChoice, import.
vi.mock("@siesta/core", () => ({
  MAIN_GROUP: "main",
  accountsService: {
    list: accountsListMock,
    isActive: (slug: string) => slug === activeSlugMock(),
    groups: groupsMock,
  },
}));

import { handleAccountDatasource } from "./piDatasources.js";

beforeEach(() => {
  sendToPropertyInspector.mockClear();
  accountsListMock.mockReset();
  activeSlugMock.mockReset();
  groupsMock.mockReset().mockReturnValue([{ id: "main", name: "Main", isMain: true }]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeAccount(slug: string, displayName = slug) {
  return {
    slug,
    displayName,
    email: `${slug}@example.com`,
    tier: "max",
    rateLimitTier: "default",
    color: "#000000",
    addedAt: "2026-01-01T00:00:00.000Z",
    lastUsedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("handleAccountDatasource", () => {
  it("returns false for non-datasource events", async () => {
    const handled = await handleAccountDatasource({ payload: { event: "somethingElse" } });
    expect(handled).toBe(false);
    expect(sendToPropertyInspector).not.toHaveBeenCalled();
  });

  it("returns false when payload is null or non-object", async () => {
    expect(await handleAccountDatasource({ payload: null })).toBe(false);
    expect(await handleAccountDatasource({ payload: "string" })).toBe(false);
    expect(sendToPropertyInspector).not.toHaveBeenCalled();
  });

  it("responds to getAccounts with the account list", async () => {
    accountsListMock.mockReturnValue([fakeAccount("personal"), fakeAccount("work")]);
    activeSlugMock.mockReturnValue("personal");

    const handled = await handleAccountDatasource({ payload: { event: "getAccounts" } });

    expect(handled).toBe(true);
    expect(sendToPropertyInspector).toHaveBeenCalledTimes(1);
    const call = sendToPropertyInspector.mock.calls[0]![0] as {
      event: string;
      items: Array<{ value: string; label: string }>;
    };
    expect(call.event).toBe("getAccounts");
    expect(call.items).toEqual([
      { value: "personal", label: "personal ●" },
      { value: "work", label: "work" },
    ]);
  });

  it("prepends a synthetic 'Active account' entry for getAccountsIncludingActive", async () => {
    accountsListMock.mockReturnValue([fakeAccount("only")]);
    activeSlugMock.mockReturnValue(null);

    const handled = await handleAccountDatasource({
      payload: { event: "getAccountsIncludingActive" },
    });

    expect(handled).toBe(true);
    const call = sendToPropertyInspector.mock.calls[0]![0] as {
      event: string;
      items: Array<{ value: string; label: string }>;
    };
    expect(call.event).toBe("getAccountsIncludingActive");
    expect(call.items[0]).toEqual({ value: "", label: "Active account" });
    expect(call.items[1]).toEqual({ value: "only", label: "only" });
  });

  describe("with a second group", () => {
    beforeEach(() => {
      accountsListMock.mockReturnValue([fakeAccount("ada")]);
      groupsMock.mockReturnValue([
        { id: "main", name: "Main", isMain: true },
        { id: "work", name: "Work", isMain: false },
      ]);
    });

    it.each([
      ["getAccountsIncludingActive", ["", "group:work", "ada"]],
      ["getGroups", ["", "work"]],
      ["getGroupsIncludingAll", ["", "main", "work"]],
    ])("answers %s", async (event, values) => {
      expect(await handleAccountDatasource({ payload: { event } })).toBe(true);
      const call = sendToPropertyInspector.mock.calls[0] as unknown as [{ items: { value: string }[] }];
      expect(call[0].items.map((i) => i.value)).toEqual(values);
    });
  });

  it("does not mistake an inherited property name for a dropdown", async () => {
    expect(await handleAccountDatasource({ payload: { event: "toString" } })).toBe(false);
  });
});
