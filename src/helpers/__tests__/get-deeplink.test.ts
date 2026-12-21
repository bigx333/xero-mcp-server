import { beforeEach, describe, expect, it, vi } from "vitest";

const getShortCodeMock = vi.fn();
const xeroClientMock = {
  isBrokerMode: true,
  getShortCode: getShortCodeMock,
};

vi.mock("../../clients/xero-client.js", () => ({
  xeroClient: xeroClientMock,
}));

describe("getDeepLink", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    xeroClientMock.isBrokerMode = true;
  });

  it("returns manual journal deep link without calling getShortCode() in broker mode", async () => {
    const { DeepLinkType, getDeepLink } = await import("../get-deeplink.js");

    const link = await getDeepLink(DeepLinkType.MANUAL_JOURNAL, "mj-123");

    expect(link).toBe("https://go.xero.com/Journal/View.aspx?invoiceID=mj-123");
    expect(getShortCodeMock).not.toHaveBeenCalled();
  });

  it("returns null instead of throwing when getShortCode() fails in broker mode", async () => {
    getShortCodeMock.mockRejectedValue(
      new Error("Failed to get Organisation short code: 403: path not allowed"),
    );

    const { DeepLinkType, getDeepLink } = await import("../get-deeplink.js");

    const link = await getDeepLink(DeepLinkType.INVOICE, "inv-123");

    expect(link).toBeNull();
  });

  it("preserves upstream throw behavior when getShortCode() fails outside broker mode", async () => {
    xeroClientMock.isBrokerMode = false;
    getShortCodeMock.mockRejectedValue(
      new Error("Failed to get Organisation short code: boom"),
    );

    const { DeepLinkType, getDeepLink } = await import("../get-deeplink.js");

    await expect(
      getDeepLink(DeepLinkType.INVOICE, "inv-123"),
    ).rejects.toThrow("Failed to get Organisation short code: boom");
  });
});
