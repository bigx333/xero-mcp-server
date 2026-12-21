import http, { IncomingMessage, ServerResponse } from "node:http";
import https from "node:https";
import { AddressInfo } from "node:net";

import axios from "axios";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type {
  BearerTokenXeroClient,
  BrokerXeroClient,
  CustomConnectionsXeroClient,
  createXeroClient as CreateXeroClientFn,
  normalizeApiBaseUrl as NormalizeApiBaseUrlFn,
  XERO_API_CLIENT_PREFIXES as XeroApiClientPrefixes,
} from "../xero-client.js";

interface RecordedRequest {
  method: string;
  url: string;
  host: string | undefined;
  authorization: string | undefined;
  tenantId: string | undefined;
}

describe("xero-client broker mode and tenant pinning", () => {
  let server: http.Server;
  let brokerBaseUrl: string;
  let recordedRequests: RecordedRequest[] = [];
  let connectionsPayload: Array<{
    id: string;
    tenantId: string;
    tenantName: string;
    updatedDateUtc?: string;
  }> = [];

  let createXeroClient: typeof CreateXeroClientFn;
  let normalizeApiBaseUrl: typeof NormalizeApiBaseUrlFn;
  let BrokerClientCtor: typeof BrokerXeroClient;
  let BearerClientCtor: typeof BearerTokenXeroClient;
  let CustomClientCtor: typeof CustomConnectionsXeroClient;
  let apiClientPrefixes: typeof XeroApiClientPrefixes;

  let httpsRequestSpy: ReturnType<typeof vi.spyOn>;

  const savedEnv = { ...process.env };

  beforeAll(async () => {
    server = http.createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "";
      recordedRequests.push({
        method: req.method ?? "",
        url,
        host: req.headers.host,
        authorization: req.headers.authorization,
        tenantId:
          typeof req.headers["xero-tenant-id"] === "string"
            ? req.headers["xero-tenant-id"]
            : undefined,
      });

      if (url.startsWith("/redirect-me/")) {
        res.statusCode = 302;
        res.setHeader(
          "location",
          "https://api.xero.com/api.xro/2.0/Organisation",
        );
        res.end();
        return;
      }

      if (url === "/html-connections/connections") {
        res.statusCode = 200;
        res.setHeader("content-type", "text/html");
        res.end("<html><body>Not a broker</body></html>");
        return;
      }

      res.setHeader("content-type", "application/json");

      if (url.startsWith("/deny-org/")) {
        res.statusCode = 403;
        res.end(JSON.stringify({ detail: "path not allowed" }));
        return;
      }

      if (url.endsWith("/connections") && req.method === "GET") {
        res.statusCode = 200;
        res.end(JSON.stringify(connectionsPayload));
        return;
      }

      if (url.includes("/connections/") && req.method === "DELETE") {
        res.statusCode = 204;
        res.end();
        return;
      }

      // Mirror xero-token-broker RuleAuthorizer: every path except /connections
      // requires a xero-tenant-id header.
      if (!req.headers["xero-tenant-id"]) {
        res.statusCode = 403;
        res.end(JSON.stringify({ detail: "xero-tenant-id is required" }));
        return;
      }

      if (url.endsWith("/api.xro/2.0/Organisation")) {
        const tenantHeader = req.headers["xero-tenant-id"];
        res.statusCode = 200;
        res.end(
          JSON.stringify({
            Organisations: [
              {
                OrganisationID: tenantHeader,
                Name: "Mock Org",
                ShortCode: "!MOCK1",
              },
            ],
          }),
        );
        return;
      }

      if (url.endsWith("/assets.xro/1.0/AssetTypes")) {
        res.statusCode = 200;
        res.end(JSON.stringify([]));
        return;
      }

      if (url.includes("/files.xro/1.0/Files/")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ Id: "file-1", Name: "doc.pdf" }));
        return;
      }

      if (url.endsWith("/projects.xro/2.0/Projects")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ items: [] }));
        return;
      }

      if (url.endsWith("/payroll.xro/1.0/Employees")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ Employees: [] }));
        return;
      }

      if (url.endsWith("/bankfeeds.xro/1.0/FeedConnections")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ items: [] }));
        return;
      }

      if (url.endsWith("/payroll.xro/2.0/Benefits")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ benefits: [] }));
        return;
      }

      if (url.endsWith("/payroll.xro/2.0/Deductions")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ deductions: [] }));
        return;
      }

      if (url.includes("/appstore/2.0/subscriptions/")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ id: "sub-1" }));
        return;
      }

      if (url.endsWith("/finance.xro/1.0/CashValidation")) {
        res.statusCode = 200;
        res.end(JSON.stringify([]));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ detail: `unhandled mock route: ${url}` }));
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address() as AddressInfo;
    brokerBaseUrl = `http://127.0.0.1:${address.port}`;

    // Provide valid env so importing xero-client.ts succeeds cleanly.
    process.env.XERO_API_BASE_URL = brokerBaseUrl;
    process.env.XERO_BROKER_API_KEY = "xrb_local_0123456789abcdef_initial";
    delete process.env.XERO_CLIENT_BEARER_TOKEN;
    delete process.env.XERO_CLIENT_ID;
    delete process.env.XERO_CLIENT_SECRET;
    delete process.env.XERO_TENANT_ID;

    const mod = await import("../xero-client.js");
    createXeroClient = mod.createXeroClient;
    normalizeApiBaseUrl = mod.normalizeApiBaseUrl;
    BrokerClientCtor = mod.BrokerXeroClient;
    BearerClientCtor = mod.BearerTokenXeroClient;
    CustomClientCtor = mod.CustomConnectionsXeroClient;
    apiClientPrefixes = mod.XERO_API_CLIENT_PREFIXES;
  });

  afterAll(async () => {
    process.env = savedEnv;
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  beforeEach(() => {
    recordedRequests = [];
    connectionsPayload = [
      {
        id: "conn-older",
        tenantId: "tenant-older",
        tenantName: "Older Org",
        updatedDateUtc: "2026-01-01T00:00:00Z",
      },
      {
        id: "conn-newer",
        tenantId: "tenant-newer",
        tenantName: "Newer Org",
        updatedDateUtc: "2026-06-01T00:00:00Z",
      },
    ];

    // Hard transport guard: any HTTPS call (including any *.xero.com host)
    // immediately fails the test.
    httpsRequestSpy = vi.spyOn(https, "request").mockImplementation((() => {
      throw new Error("Unexpected outbound HTTPS request (possible *.xero.com leak)");
    }) as typeof https.request);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("routing every xero-node API client through the broker", () => {
    it("rewrites basePath on every xero-node API client and routes real HTTP calls to the broker", async () => {
      const brokerKey = "xrb_local_0123456789abcdef_secretkey";
      const tenantId = "tenant-pinned-123";

      const client = createXeroClient({
        XERO_API_BASE_URL: `${brokerBaseUrl}/`,
        XERO_BROKER_API_KEY: brokerKey,
        XERO_TENANT_ID: tenantId,
      });

      expect(client).toBeInstanceOf(BrokerClientCtor);

      // Verify no property with a basePath still points to xero.com.
      for (const [, value] of Object.entries(client)) {
        if (
          value &&
          typeof value === "object" &&
          "basePath" in value &&
          typeof value.basePath === "string"
        ) {
          expect(value.basePath.startsWith(brokerBaseUrl)).toBe(true);
          expect(value.basePath.toLowerCase()).not.toContain("xero.com");
        }
      }

      await client.authenticate();
      // Pinned tenant skips /connections.
      expect(recordedRequests).toHaveLength(0);

      // Exercise real HTTP requests through EVERY xero-node API client.
      await client.accountingApi.getOrganisations(client.tenantId);
      await client.assetApi.getAssetTypes(client.tenantId);
      await client.filesApi.getFile(client.tenantId, "file-1");
      await client.projectApi.getProjects(client.tenantId);
      await client.payrollAUApi.getEmployees(client.tenantId);
      await client.bankFeedsApi.getFeedConnections(client.tenantId);
      await client.payrollUKApi.getBenefits(client.tenantId);
      await client.payrollNZApi.getDeductions(client.tenantId);
      // appStoreApi omits xero-tenant-id; reference broker rejects non-/connections
      // tenantless requests with 403, proving both routing and broker contract.
      await expect(client.appStoreApi.getSubscription("sub-1")).rejects.toContain(
        "xero-tenant-id is required",
      );
      await client.financeApi.getCashValidation(client.tenantId);

      expect(recordedRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /api.xro/2.0/Organisation",
        "GET /assets.xro/1.0/AssetTypes",
        "GET /files.xro/1.0/Files/file-1",
        "GET /projects.xro/2.0/Projects",
        "GET /payroll.xro/1.0/Employees",
        "GET /bankfeeds.xro/1.0/FeedConnections",
        "GET /payroll.xro/2.0/Benefits",
        "GET /payroll.xro/2.0/Deductions",
        "GET /appstore/2.0/subscriptions/sub-1",
        "GET /finance.xro/1.0/CashValidation",
      ]);

      for (const req of recordedRequests) {
        expect(req.authorization).toBe(`Bearer ${brokerKey}`);
      }

      // Every tenant-scoped API sends xero-tenant-id; appStoreApi is tenantless.
      const tenantScopedRequests = recordedRequests.filter(
        (r) => !r.url.startsWith("/appstore/"),
      );
      expect(tenantScopedRequests).toHaveLength(9);
      for (const req of tenantScopedRequests) {
        expect(req.tenantId).toBe(tenantId);
      }

      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("supports a broker URL with a path prefix and strips trailing slashes", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: `${brokerBaseUrl}/xero-proxy///`,
        XERO_CLIENT_BEARER_TOKEN: "opaque-broker-key",
      });

      await client.authenticate();
      await client.accountingApi.getOrganisations(client.tenantId);

      expect(recordedRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /xero-proxy/connections",
        "GET /xero-proxy/api.xro/2.0/Organisation",
      ]);
      expect(recordedRequests[0].tenantId).toBeUndefined();
      expect(recordedRequests[1].tenantId).toBe("tenant-newer");
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });
  });

  describe("/connections, getShortCode, and disconnect in broker mode", () => {
    it("fetches /connections from the broker without xero-tenant-id and selects the newest tenant", async () => {
      const brokerKey = "xrb_local_0123456789abcdef_connkey";
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: brokerKey,
      });

      await client.authenticate();

      expect(client.tenantId).toBe("tenant-newer");
      expect(client.tenants).toHaveLength(2);
      expect(recordedRequests).toEqual([
        {
          method: "GET",
          url: "/connections",
          host: new URL(brokerBaseUrl).host,
          authorization: `Bearer ${brokerKey}`,
          tenantId: undefined,
        },
      ]);
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("routes updateTenants(true), getShortCode(), and disconnect() through the broker", async () => {
      const brokerKey = "xrb_local_0123456789abcdef_fullkey";
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: brokerKey,
      });

      const tenants = await client.updateTenants(true);
      expect(tenants[0].tenantId).toBe("tenant-newer");
      expect(tenants[0].orgData?.shortCode).toBe("!MOCK1");

      const shortCode = await client.getShortCode();
      expect(shortCode).toBe("!MOCK1");

      await client.disconnect("conn-older");

      expect(recordedRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "GET /connections",
        "GET /api.xro/2.0/Organisation",
        "GET /api.xro/2.0/Organisation",
        "GET /connections",
        "GET /api.xro/2.0/Organisation",
        "DELETE /connections/conn-older",
      ]);
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("skips GET /Organisation when XERO_ORG_SHORT_CODE is set", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_shortcode",
        XERO_TENANT_ID: "tenant-1",
        XERO_ORG_SHORT_CODE: "!PINNED",
      });

      const shortCode = await client.getShortCode();
      expect(shortCode).toBe("!PINNED");
      expect(recordedRequests).toHaveLength(0);
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("does not leak the broker key when getShortCode() fails with an SDK error", async () => {
      const secretKey = "xrb_local_0123456789abcdef_neverleak";
      const client = createXeroClient({
        XERO_API_BASE_URL: `${brokerBaseUrl}/deny-org`,
        XERO_BROKER_API_KEY: secretKey,
        XERO_TENANT_ID: "tenant-1",
      });

      let caughtMessage = "";
      try {
        await client.getShortCode();
      } catch (err) {
        caughtMessage = (err as Error).message;
      }

      expect(caughtMessage).toContain("Failed to get Organisation short code:");
      expect(caughtMessage).toContain("403: path not allowed");
      expect(caughtMessage).not.toContain(secretKey);
      expect(caughtMessage).not.toContain("Bearer");
    });

    it("refuses to follow HTTP redirects from the broker on both /connections and SDK calls", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: `${brokerBaseUrl}/redirect-me`,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_noredir",
      });

      await expect(client.authenticate()).rejects.toThrow();
      await expect(
        client.accountingApi.getOrganisations("tenant-1"),
      ).rejects.toBeDefined();
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("rejects non-JSON /connections payloads and clears stale tenantId on empty connections", async () => {
      const htmlClient = createXeroClient({
        XERO_API_BASE_URL: `${brokerBaseUrl}/html-connections`,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_html",
      });
      await expect(htmlClient.authenticate()).rejects.toThrow(
        /Invalid \/connections response/,
      );

      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_empty",
      });
      await client.authenticate();
      expect(client.tenantId).toBe("tenant-newer");

      connectionsPayload = [];
      await expect(client.authenticate()).rejects.toThrow(
        /No Xero connections returned/,
      );
      expect(client.tenantId).toBe("");
    });

    it("blocks OAuth lifecycle methods so identity.xero.com can never be called", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_oauthguard",
      });

      await expect(client.initialize()).rejects.toThrow(/broker mode/i);
      await expect(client.buildConsentUrl()).rejects.toThrow(/broker mode/i);
      await expect(client.apiCallback("http://localhost/cb")).rejects.toThrow(
        /broker mode/i,
      );
      await expect(client.refreshToken()).rejects.toThrow(/broker mode/i);
      await expect(client.revokeToken()).rejects.toThrow(/broker mode/i);
      await expect(
        client.refreshWithRefreshToken("id", "secret", "refresh"),
      ).rejects.toThrow(/broker mode/i);
      await expect(client.getClientCredentialsToken()).rejects.toThrow(
        /broker mode/i,
      );
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });
  });

  describe("tenant pinning (XERO_TENANT_ID)", () => {
    it("pins tenantId in broker mode and does not let updateTenants overwrite it", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_pin",
        XERO_TENANT_ID: "tenant-older",
      });

      expect(client.tenantId).toBe("tenant-older");

      // authenticate() skips /connections when tenant is pinned.
      await client.authenticate();
      expect(recordedRequests).toHaveLength(0);
      expect(client.tenantId).toBe("tenant-older");

      // Even if updateTenants() is explicitly called and tenant-newer is first,
      // the pinned tenant wins.
      const tenants = await client.updateTenants(false);
      expect(tenants[0].tenantId).toBe("tenant-newer");
      expect(client.tenantId).toBe("tenant-older");

      await client.accountingApi.getOrganisations(client.tenantId);
      expect(recordedRequests[1].tenantId).toBe("tenant-older");
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("pins tenantId in upstream BearerTokenXeroClient without calling /connections during authenticate", async () => {
      const client = createXeroClient({
        XERO_CLIENT_BEARER_TOKEN: "eyJ-upstream-jwt",
        XERO_TENANT_ID: "tenant-pinned-bearer",
      });

      expect(client).toBeInstanceOf(BearerClientCtor);
      expect(client.tenantId).toBe("tenant-pinned-bearer");

      await client.authenticate();
      expect(client.tenantId).toBe("tenant-pinned-bearer");
      expect(httpsRequestSpy).not.toHaveBeenCalled();
    });

    it("pins tenantId in upstream CustomConnectionsXeroClient without calling /connections", async () => {
      const axiosPostSpy = vi.spyOn(axios, "post").mockResolvedValue({
        data: {
          access_token: "eyJ-custom-token",
          expires_in: 1800,
          token_type: "Bearer",
        },
      });
      const axiosGetSpy = vi.spyOn(axios, "get");

      const client = createXeroClient({
        XERO_CLIENT_ID: "client-id",
        XERO_CLIENT_SECRET: "client-secret",
        XERO_TENANT_ID: "tenant-pinned-custom",
      });

      expect(client).toBeInstanceOf(CustomClientCtor);
      await client.authenticate();

      expect(axiosPostSpy).toHaveBeenCalledTimes(1);
      expect(axiosGetSpy).not.toHaveBeenCalled();
      expect(client.tenantId).toBe("tenant-pinned-custom");
    });
  });

  describe("fail-closed configuration validation", () => {
    it("fails closed if XERO_BROKER_API_KEY is set without XERO_API_BASE_URL", () => {
      expect(() =>
        createXeroClient({
          XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_secret",
        }),
      ).toThrow(/XERO_API_BASE_URL must be set/);

      expect(() =>
        createXeroClient({
          XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_secret",
          XERO_API_BASE_URL: "   ",
        }),
      ).toThrow(/XERO_API_BASE_URL must be set/);
    });

    it("fails closed if an xrb_ broker key is passed in XERO_CLIENT_BEARER_TOKEN without XERO_API_BASE_URL", () => {
      expect(() =>
        createXeroClient({
          XERO_CLIENT_BEARER_TOKEN: "xrb_local_0123456789abcdef_secret",
        }),
      ).toThrow(/XERO_API_BASE_URL must be set/);
    });

    it("fails closed if XERO_API_BASE_URL is explicitly set to empty or whitespace", () => {
      expect(() =>
        createXeroClient({
          XERO_API_BASE_URL: "",
          XERO_CLIENT_BEARER_TOKEN: "opaque-non-xrb-broker-key",
        }),
      ).toThrow(/must not be empty when set/);

      expect(() =>
        createXeroClient({
          XERO_API_BASE_URL: "   ",
          XERO_CLIENT_BEARER_TOKEN: "opaque-non-xrb-broker-key",
        }),
      ).toThrow(/must not be empty when set/);
    });

    it("fails closed if XERO_API_BASE_URL is set without a bearer token or broker API key", () => {
      expect(() =>
        createXeroClient({
          XERO_API_BASE_URL: brokerBaseUrl,
        }),
      ).toThrow(/XERO_BROKER_API_KEY or XERO_CLIENT_BEARER_TOKEN/);

      expect(() =>
        createXeroClient({
          XERO_API_BASE_URL: brokerBaseUrl,
          XERO_CLIENT_ID: "client-id",
          XERO_CLIENT_SECRET: "client-secret",
        }),
      ).toThrow(/XERO_BROKER_API_KEY or XERO_CLIENT_BEARER_TOKEN/);
    });

    it.each([
      "https://api.xero.com",
      "https://identity.xero.com",
      "https://xero.com",
      "https://API.XERO.COM.",
      "https://sub.api.xero.com/path",
    ])("rejects xero.com host %s as XERO_API_BASE_URL", (badUrl) => {
      expect(() => normalizeApiBaseUrl(badUrl)).toThrow(
        /must not point to a xero\.com host/,
      );
      expect(() =>
        createXeroClient({
          XERO_API_BASE_URL: badUrl,
          XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_secret",
        }),
      ).toThrow(/must not point to a xero\.com host/);
    });

    it.each([
      "not-a-url",
      "ftp://broker.example.test",
      "https://user:pass@broker.example.test",
      "https://broker.example.test?foo=bar",
      "https://broker.example.test#frag",
    ])("rejects invalid XERO_API_BASE_URL %s", (badUrl) => {
      expect(() => normalizeApiBaseUrl(badUrl)).toThrow(
        /Invalid XERO_API_BASE_URL/,
      );
    });

    it("prefers XERO_BROKER_API_KEY over XERO_CLIENT_BEARER_TOKEN when both are set", async () => {
      const client = createXeroClient({
        XERO_API_BASE_URL: brokerBaseUrl,
        XERO_BROKER_API_KEY: "xrb_local_0123456789abcdef_preferred",
        XERO_CLIENT_BEARER_TOKEN: "fallback-token",
        XERO_TENANT_ID: "tenant-1",
      });

      await client.authenticate();
      await client.accountingApi.getOrganisations(client.tenantId);

      expect(recordedRequests[0].authorization).toBe(
        "Bearer xrb_local_0123456789abcdef_preferred",
      );
    });
  });

  describe("default upstream behaviour without new env vars", () => {
    it("creates CustomConnectionsXeroClient with upstream api.xero.com basePaths", () => {
      const client = createXeroClient({
        XERO_CLIENT_ID: "client-id",
        XERO_CLIENT_SECRET: "client-secret",
      });

      expect(client).toBeInstanceOf(CustomClientCtor);
      expect(client.tenantId).toBe("");
      for (const [apiName, prefix] of apiClientPrefixes) {
        expect(client[apiName].basePath).toBe(`https://api.xero.com${prefix}`);
      }
    });

    it("creates BearerTokenXeroClient with upstream api.xero.com basePaths", () => {
      const client = createXeroClient({
        XERO_CLIENT_BEARER_TOKEN: "eyJ-upstream-jwt",
      });

      expect(client).toBeInstanceOf(BearerClientCtor);
      expect(client.tenantId).toBe("");
      for (const [apiName, prefix] of apiClientPrefixes) {
        expect(client[apiName].basePath).toBe(`https://api.xero.com${prefix}`);
      }
    });

    it("throws the original upstream error when no credentials are set", () => {
      expect(() => createXeroClient({})).toThrow(
        "Environment Variables not set - please check your .env file",
      );
    });

    it("preserves upstream CustomConnectionsXeroClient /connections discovery when XERO_TENANT_ID is unset", async () => {
      const axiosPostSpy = vi.spyOn(axios, "post").mockResolvedValue({
        data: {
          access_token: "eyJ-custom-token",
          expires_in: 1800,
          token_type: "Bearer",
        },
      });
      const axiosGetSpy = vi.spyOn(axios, "get").mockResolvedValue({
        data: [{ tenantId: "tenant-first" }, { tenantId: "tenant-second" }],
      });

      const client = createXeroClient({
        XERO_CLIENT_ID: "client-id",
        XERO_CLIENT_SECRET: "client-secret",
      });

      await client.authenticate();

      expect(axiosPostSpy).toHaveBeenCalledWith(
        "https://identity.xero.com/connect/token",
        expect.any(String),
        expect.any(Object),
      );
      expect(axiosGetSpy).toHaveBeenCalledWith(
        "https://api.xero.com/connections",
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: "Bearer eyJ-custom-token",
          }),
        }),
      );
      expect(client.tenantId).toBe("tenant-first");
    });

    it("preserves upstream BearerTokenXeroClient updateTenants() call when XERO_TENANT_ID is unset", async () => {
      const client = createXeroClient({
        XERO_CLIENT_BEARER_TOKEN: "eyJ-upstream-jwt",
      });

      const updateTenantsSpy = vi
        .spyOn(client, "updateTenants")
        .mockResolvedValue([]);

      await client.authenticate();

      expect(updateTenantsSpy).toHaveBeenCalledTimes(1);
      expect(updateTenantsSpy).toHaveBeenCalledWith();
    });
  });
});
