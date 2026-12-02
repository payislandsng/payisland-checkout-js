import { afterEach, describe, expect, it, vi } from "vitest";
import { close, open } from "../src";
import { resolveApiBaseUrl, stagingCheckoutUrl } from "../src/utils";

afterEach(() => {
  close(false);
  vi.unstubAllGlobals();
});

function atHost(host: string, test: () => void): void {
  const originalWindow = window;
  vi.stubGlobal("window", { location: new URL(`https://${host}`) });
  try {
    test();
  } finally {
    vi.stubGlobal("window", originalWindow);
  }
}

const api = "https://ags-staging.payislands.com";
const hosted = "https://checkout-demo.payislands.com";
const reference = "SYNTHETIC-STAGING-123";
function frame(): HTMLIFrameElement | null {
  return (
    document
      .querySelector("[data-payisland-checkout]")
      ?.shadowRoot?.querySelector("iframe") ?? null
  );
}
function mockFetch(authorizationUrl = `${hosted}/pay`) {
  const fetch = vi.fn(
    async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/verify/")
            ? { status: "paid", reference }
            : {
                reference,
                amount: 1000,
                status: "pending",
                channels: ["card"],
                authorization_url: authorizationUrl,
              },
        ),
        { headers: { "content-type": "application/json" } },
      ),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("staging endpoint isolation", () => {
  it.each([
    "dashboard-staging.payislands.com",
    "www.dashboard-staging.payislands.com",
    "app-demo.payislands.com",
    "www.app-demo.payislands.com",
    "checkout-demo.payislands.com",
    "www.checkout-demo.payislands.com",
  ])("defaults %s to the staging API", (host) => {
    atHost(host, () => {
      expect(resolveApiBaseUrl()).toBe(api);
      expect(() => resolveApiBaseUrl(undefined, "production")).toThrow();
      expect(() => resolveApiBaseUrl("https://ags.payislands.com")).toThrow();
    });
  });

  it("supports explicit staging on an external merchant without arbitrary overrides", () => {
    atHost("merchant.example", () => {
      expect(resolveApiBaseUrl(undefined, "staging")).toBe(api);
      expect(resolveApiBaseUrl(`${api}/`, "staging")).toBe(api);
      expect(() =>
        resolveApiBaseUrl("https://other.example", "staging"),
      ).toThrow();
    });
  });

  it.each([
    "https://ags.payislands.com",
    "http://ags-staging.payislands.com",
    "https://ags-staging.payislands.com.evil.example",
    "https://user@ags-staging.payislands.com",
    `${api}:444`,
    `${api}/api`,
    `${api}?target=production`,
    `${api}#production`,
  ])("refuses staging API override %s", (override) => {
    expect(() => resolveApiBaseUrl(override, "staging")).toThrow();
  });

  it("rejects invalid environment values rather than silently using production", () => {
    expect(() => resolveApiBaseUrl(undefined, "stagng" as "staging")).toThrow();
  });

  it("preserves production default and existing production override restrictions", () => {
    atHost("merchant.example", () => {
      expect(resolveApiBaseUrl()).toBe("https://ags.payislands.com");
      expect(resolveApiBaseUrl(undefined, "production")).toBe(
        "https://ags.payislands.com",
      );
      expect(() => resolveApiBaseUrl(api, "production")).toThrow();
      expect(() => resolveApiBaseUrl("https://arbitrary.example")).toThrow();
    });
    expect(resolveApiBaseUrl("http://127.0.0.1:43200")).toBe(
      "http://127.0.0.1:43200",
    );
  });

  it.each([
    "https://checkout.payislands.com/pay",
    "http://checkout-demo.payislands.com/pay",
    "https://checkout-demo.payislands.com.evil.example/pay",
    "https://user@checkout-demo.payislands.com/pay",
    "not a URL",
  ])("refuses non-staging hosted URL %s", (url) => {
    expect(() => stagingCheckoutUrl(url)).toThrow();
  });

  it("keeps bootstrap, iframe verification and receipt on staging only", async () => {
    const fetch = mockFetch();
    const navigate = vi.fn();
    open({ reference, environment: "staging", __navigate: navigate });
    await vi.waitFor(() => expect(frame()).toBeTruthy());
    const iframe = frame()!;
    expect(new URL(iframe.src).origin).toBe(hosted);
    if (!iframe.contentWindow)
      Object.defineProperty(iframe, "contentWindow", { value: {} });
    const event = {
      source: iframe.contentWindow,
      data: {
        source: "payisland-card-frame",
        event: "card.finished",
        reference,
      },
    };
    window.dispatchEvent(
      new MessageEvent("message", {
        ...event,
        origin: "https://checkout.payislands.com",
      }),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new MessageEvent("message", { ...event, origin: hosted }),
    );
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls as unknown as [
      string,
      RequestInit,
    ][]) {
      expect(new URL(url).origin).toBe(api);
      expect(init.redirect).toBe("error");
    }
    expect(new URL(navigate.mock.calls[0][0]).origin).toBe(hosted);
  });

  it("rejects a production authorization URL without creating a production iframe", async () => {
    const fetch = mockFetch("https://checkout.payislands.com/pay");
    const onError = vi.fn();
    open({ reference, environment: "staging", onError });
    await vi.waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ code: "checkout_url_not_allowed" }),
      ),
    );
    expect(frame()).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects a production receipt override before any API request", () => {
    const fetch = mockFetch();
    const onError = vi.fn();
    open({
      reference,
      environment: "staging",
      __receiptBaseUrl: "https://checkout.payislands.com",
      onError,
    });
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ code: "checkout_url_not_allowed" }),
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not fall back to production when staging fetch fails or redirects", async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError("redirect refused"));
    vi.stubGlobal("fetch", fetch);
    const onError = vi.fn();
    open({ reference, environment: "staging", onError });
    await vi.waitFor(() => expect(onError).toHaveBeenCalled());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toMatch(
      /^https:\/\/ags-staging\.payislands\.com\//,
    );
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: "error" });
  });
});
