import axios, { AxiosError, AxiosRequestConfig } from "axios";
import dotenv from "dotenv";
import {
  IXeroClientConfig,
  Organisation,
  TokenSet,
  XeroClient,
} from "xero-node";

import { ensureError } from "../helpers/ensure-error.js";
import { formatError } from "../helpers/format-error.js";

dotenv.config();

const grant_type = "client_credentials";

export const XERO_API_CLIENT_PREFIXES = [
  ["accountingApi", "/api.xro/2.0"],
  ["assetApi", "/assets.xro/1.0"],
  ["filesApi", "/files.xro/1.0"],
  ["projectApi", "/projects.xro/2.0"],
  ["payrollAUApi", "/payroll.xro/1.0"],
  ["bankFeedsApi", "/bankfeeds.xro/1.0"],
  ["payrollUKApi", "/payroll.xro/2.0"],
  ["payrollNZApi", "/payroll.xro/2.0"],
  ["appStoreApi", "/appstore/2.0"],
  ["financeApi", "/finance.xro/1.0"],
] as const;

interface XeroConnection {
  id?: string;
  authEventId?: string;
  tenantId: string;
  tenantType?: string;
  tenantName?: string;
  createdDateUtc?: string;
  updatedDateUtc?: string;
  orgData?: Organisation;
}

function isXeroHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/, "");
  return normalized === "xero.com" || normalized.endsWith(".xero.com");
}

export function normalizeApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid XERO_API_BASE_URL: must be a valid http(s) URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      "Invalid XERO_API_BASE_URL: protocol must be http: or https:",
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error(
      "Invalid XERO_API_BASE_URL: must not contain embedded credentials",
    );
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      "Invalid XERO_API_BASE_URL: must not contain a query string or fragment",
    );
  }

  if (!parsed.hostname) {
    throw new Error("Invalid XERO_API_BASE_URL: hostname is required");
  }

  if (isXeroHost(parsed.hostname)) {
    throw new Error(
      "Invalid XERO_API_BASE_URL: must not point to a xero.com host",
    );
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${normalizedPath}`;
}

export abstract class MCPXeroClient extends XeroClient {
  public tenantId: string;
  public readonly isBrokerMode: boolean = false;
  protected readonly pinnedTenantId?: string;
  private shortCode: string;

  protected constructor(
    config?: IXeroClientConfig,
    pinnedTenantId?: string,
    orgShortCode?: string,
  ) {
    super(config);
    this.pinnedTenantId = pinnedTenantId;
    this.tenantId = pinnedTenantId ?? "";
    this.shortCode = orgShortCode ?? "";
  }

  public abstract authenticate(): Promise<void>;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override async updateTenants(fullOrgDetails?: boolean): Promise<any[]> {
    await super.updateTenants(fullOrgDetails);
    if (this.pinnedTenantId) {
      this.tenantId = this.pinnedTenantId;
    } else if (this.tenants && this.tenants.length > 0) {
      this.tenantId = this.tenants[0].tenantId;
    }
    return this.tenants;
  }

  private async getOrganisation(): Promise<Organisation> {
    await this.authenticate();

    const organisationResponse = await this.accountingApi.getOrganisations(
      this.tenantId || "",
    );

    const organisation = organisationResponse.body.organisations?.[0];

    if (!organisation) {
      throw new Error("Failed to retrieve organisation");
    }

    return organisation;
  }

  public async getShortCode(): Promise<string | undefined> {
    if (!this.shortCode) {
      try {
        const organisation = await this.getOrganisation();
        this.shortCode = organisation.shortCode ?? "";
      } catch (error: unknown) {
        const message = this.isBrokerMode
          ? formatError(error)
          : ensureError(error).message;

        throw new Error(
          `Failed to get Organisation short code: ${message}`,
        );
      }
    }
    return this.shortCode;
  }
}

export class CustomConnectionsXeroClient extends MCPXeroClient {
  private readonly clientId: string;
  private readonly clientSecret: string;

  // Legacy scopes (deprecated but still supported for existing apps)
  private readonly XERO_DEFAULT_AUTH_SCOPES_V1 = [
    "accounting.transactions",
    "accounting.contacts",
    "accounting.settings",
    "accounting.reports.read",
    "payroll.settings",
    "payroll.employees",
    "payroll.timesheets",
  ].join(" ");

  // Granular scopes (required for new apps)
  private readonly XERO_DEFAULT_AUTH_SCOPES_V2 = [
    "accounting.invoices",
    "accounting.payments",
    "accounting.banktransactions",
    "accounting.manualjournals",
    "accounting.reports.aged.read",
    "accounting.reports.balancesheet.read",
    "accounting.reports.profitandloss.read",
    "accounting.reports.trialbalance.read",
    "accounting.contacts",
    "accounting.settings",
    "payroll.settings",
    "payroll.employees",
    "payroll.timesheets",
  ].join(" ");

  constructor(config: {
    clientId: string;
    clientSecret: string;
    grantType: string;
    tenantId?: string;
    orgShortCode?: string;
  }) {
    super(config, config.tenantId, config.orgShortCode);
    this.clientId = config.clientId;
    this.clientSecret = config.clientSecret;
  }

  private formatTokenError(error: unknown, context: string): Error {
    const axiosError = error as AxiosError;
    const data = axiosError.response?.data;
    const message =
      typeof data === "object" ? JSON.stringify(data) : data || axiosError.message;
    return new Error(`Failed to get Xero token${context}: ${message}`);
  }

  public async getClientCredentialsToken(): Promise<TokenSet> {
    // If XERO_SCOPES is set, use that
    if (process.env.XERO_SCOPES) {                                                                                                                                                     
      try {
        return await this.requestToken(process.env.XERO_SCOPES);
      } catch (envError) {
        throw this.formatTokenError(envError, " with XERO_SCOPES");
      }
    }

    // Else if XERO_SCOPES is not set, try V1 scopes first (for existing apps), fallback to V2 scopes (for new apps) only on invalid_scope error
    try {
      return await this.requestToken(this.XERO_DEFAULT_AUTH_SCOPES_V1);
    } catch (error) {
      const axiosError = error as AxiosError;
      const isInvalidScope =
        axiosError.response?.status === 400 &&
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (axiosError.response?.data as any)?.error === "invalid_scope";

      if (!isInvalidScope) {
        throw this.formatTokenError(error, " with V1 scopes");
      }

      try {
        return await this.requestToken(this.XERO_DEFAULT_AUTH_SCOPES_V2);
      } catch (v2Error) {
        throw this.formatTokenError(v2Error, " with V2 scopes");
      }
    }
  }

  private async requestToken(scope: string): Promise<TokenSet> {
    const credentials = Buffer.from(
      `${this.clientId}:${this.clientSecret}`,
    ).toString("base64");

    const response = await axios.post(
      "https://identity.xero.com/connect/token",
      `grant_type=client_credentials&scope=${encodeURIComponent(scope)}`,
      {
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
      },
    );

    if (this.pinnedTenantId) {
      this.tenantId = this.pinnedTenantId;
    } else {
      // Get the tenant ID from the connections endpoint
      const token = response.data.access_token;
      const connectionsResponse = await axios.get(
        "https://api.xero.com/connections",
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        },
      );

      if (connectionsResponse.data && connectionsResponse.data.length > 0) {
        this.tenantId = connectionsResponse.data[0].tenantId;
      }
    }

    return response.data;
  }

  public async authenticate() {
    const tokenResponse = await this.getClientCredentialsToken();

    this.setTokenSet({
      access_token: tokenResponse.access_token,
      expires_in: tokenResponse.expires_in,
      token_type: tokenResponse.token_type,
    });
  }
}

export class BearerTokenXeroClient extends MCPXeroClient {
  private readonly bearerToken: string;

  constructor(config: {
    bearerToken: string;
    tenantId?: string;
    orgShortCode?: string;
  }) {
    super(undefined, config.tenantId, config.orgShortCode);
    this.bearerToken = config.bearerToken;
  }

  async authenticate(): Promise<void> {
    this.setTokenSet({
      access_token: this.bearerToken,
    });

    if (this.pinnedTenantId) {
      this.tenantId = this.pinnedTenantId;
      return;
    }

    await this.updateTenants();
  }
}

const BROKER_OAUTH_UNSUPPORTED_MESSAGE =
  "OAuth lifecycle methods are not supported when using XERO_API_BASE_URL (broker mode); the token broker manages Xero OAuth tokens.";

export class BrokerXeroClient extends MCPXeroClient {
  public override readonly isBrokerMode = true;
  private readonly bearerToken: string;
  public readonly apiBaseUrl: string;
  private brokerTenants: XeroConnection[];

  constructor(config: {
    bearerToken: string;
    apiBaseUrl: string;
    tenantId?: string;
    orgShortCode?: string;
  }) {
    super(undefined, config.tenantId, config.orgShortCode);
    const trimmedToken = config.bearerToken.trim();
    if (!trimmedToken) {
      throw new Error(
        "XERO_BROKER_API_KEY or XERO_CLIENT_BEARER_TOKEN must not be empty",
      );
    }
    this.bearerToken = trimmedToken;
    this.apiBaseUrl = normalizeApiBaseUrl(config.apiBaseUrl);
    this.brokerTenants = [];

    const disableRedirects = {
      applyToRequest(requestOptions: AxiosRequestConfig): void {
        requestOptions.maxRedirects = 0;
      },
    };

    for (const [apiName, prefix] of XERO_API_CLIENT_PREFIXES) {
      this[apiName].basePath = `${this.apiBaseUrl}${prefix}`;
      this[apiName].setDefaultAuthentication(disableRedirects);
    }

    this.setTokenSet({
      access_token: this.bearerToken,
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override get tenants(): any[] {
    return this.brokerTenants;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  override async updateTenants(fullOrgDetails = false): Promise<any[]> {
    const token = this.readTokenSet()?.access_token || this.bearerToken;
    const response = await axios.get<unknown>(
      `${this.apiBaseUrl}/connections`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        maxRedirects: 0,
      },
    );

    if (!Array.isArray(response.data)) {
      this.brokerTenants = [];
      if (!this.pinnedTenantId) {
        this.tenantId = "";
      }
      throw new Error(
        "Invalid /connections response from broker: expected a JSON array",
      );
    }

    const tenants: XeroConnection[] = response.data.map((connection) => {
      if (
        typeof connection !== "object" ||
        connection === null ||
        typeof (connection as { tenantId?: unknown }).tenantId !== "string" ||
        (connection as { tenantId: string }).tenantId.trim().length === 0
      ) {
        this.brokerTenants = [];
        if (!this.pinnedTenantId) {
          this.tenantId = "";
        }
        throw new Error(
          "Invalid /connections response from broker: connection missing tenantId",
        );
      }
      return { ...(connection as XeroConnection) };
    });

    if (fullOrgDetails) {
      const orgData = await Promise.all(
        tenants.map(async (tenant) => {
          const orgResponse = await this.accountingApi.getOrganisations(
            tenant.tenantId,
          );
          return orgResponse.body.organisations?.[0];
        }),
      );
      for (const tenant of tenants) {
        tenant.orgData = orgData.find(
          (org) => org?.organisationID === tenant.tenantId,
        );
      }
    }

    tenants.sort((a, b) => {
      const aTime = a.updatedDateUtc ? Date.parse(a.updatedDateUtc) : 0;
      const bTime = b.updatedDateUtc ? Date.parse(b.updatedDateUtc) : 0;
      return bTime - aTime;
    });

    this.brokerTenants = tenants;

    if (this.pinnedTenantId) {
      this.tenantId = this.pinnedTenantId;
    } else if (tenants.length > 0) {
      this.tenantId = tenants[0].tenantId;
    } else {
      this.tenantId = "";
    }

    return this.brokerTenants;
  }

  override async authenticate(): Promise<void> {
    this.setTokenSet({
      access_token: this.bearerToken,
    });

    if (this.pinnedTenantId) {
      this.tenantId = this.pinnedTenantId;
      return;
    }

    await this.updateTenants(false);

    if (!this.tenantId) {
      throw new Error(
        "No Xero connections returned by broker /connections endpoint",
      );
    }
  }

  override async disconnect(connectionId: string): Promise<TokenSet> {
    const token = this.readTokenSet()?.access_token || this.bearerToken;
    await axios.delete(
      `${this.apiBaseUrl}/connections/${encodeURIComponent(connectionId)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        maxRedirects: 0,
      },
    );
    return this.readTokenSet();
  }

  override async initialize(): Promise<XeroClient> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async buildConsentUrl(): Promise<string> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async apiCallback(): Promise<TokenSet> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async refreshToken(): Promise<TokenSet> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async revokeToken(): Promise<undefined> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async refreshWithRefreshToken(): Promise<TokenSet> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }

  override async getClientCredentialsToken(): Promise<TokenSet> {
    throw new Error(BROKER_OAUTH_UNSUPPORTED_MESSAGE);
  }
}

export function createXeroClient(
  env: NodeJS.ProcessEnv = process.env,
): MCPXeroClient {
  const clientId = env.XERO_CLIENT_ID;
  const clientSecret = env.XERO_CLIENT_SECRET;
  const bearerToken = env.XERO_CLIENT_BEARER_TOKEN;
  const brokerApiKey = env.XERO_BROKER_API_KEY?.trim() || undefined;
  const rawApiBaseUrl = env.XERO_API_BASE_URL;
  const apiBaseUrl = rawApiBaseUrl?.trim() || undefined;
  const tenantId = env.XERO_TENANT_ID?.trim() || undefined;
  const orgShortCode = env.XERO_ORG_SHORT_CODE?.trim() || undefined;

  if (brokerApiKey && !apiBaseUrl) {
    throw new Error(
      "XERO_API_BASE_URL must be set when using XERO_BROKER_API_KEY (broker mode)",
    );
  }

  if (rawApiBaseUrl !== undefined && !apiBaseUrl) {
    throw new Error("Invalid XERO_API_BASE_URL: must not be empty when set");
  }

  if (!apiBaseUrl && bearerToken?.trim().startsWith("xrb_")) {
    throw new Error(
      "XERO_API_BASE_URL must be set when using a broker API key",
    );
  }

  if (apiBaseUrl) {
    const normalizedBaseUrl = normalizeApiBaseUrl(apiBaseUrl);
    const token = brokerApiKey || bearerToken?.trim();
    if (!token) {
      throw new Error(
        "XERO_BROKER_API_KEY or XERO_CLIENT_BEARER_TOKEN must be set when XERO_API_BASE_URL is configured",
      );
    }
    return new BrokerXeroClient({
      bearerToken: token,
      apiBaseUrl: normalizedBaseUrl,
      tenantId,
      orgShortCode,
    });
  }

  if (!bearerToken && (!clientId || !clientSecret)) {
    throw Error("Environment Variables not set - please check your .env file");
  }

  return bearerToken
    ? new BearerTokenXeroClient({
        bearerToken,
        tenantId,
        orgShortCode,
      })
    : new CustomConnectionsXeroClient({
        clientId: clientId!,
        clientSecret: clientSecret!,
        grantType: grant_type,
        tenantId,
        orgShortCode,
      });
}

export const xeroClient = createXeroClient(process.env);
