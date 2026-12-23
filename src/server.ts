/**
 * Builds the MCP server for the Alternatives Partner API v3 (altdmp.io).
 *
 * Exposes the read-only private-market data endpoints (capital receivers,
 * allocators, funds, people, service providers, investors, reference data)
 * as MCP tools. The transport (stdio or HTTP) is chosen by the caller.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AltDmpClient,
  AltDmpError,
  type ListParams,
  partnersPath,
  type QueryParams,
  type RequestScope,
  type VendorFailure,
  VendorRequestError,
} from "./client.js";
import {
  createIssueWithGh,
  feedbackBody,
  feedbackShape,
  feedbackTitle,
  isGhSubmissionEnabled,
  newIssueUrl,
} from "./feedback.js";
import type { RateBudget } from "./rate-budget.js";

export const SERVER_NAME = "alternativespe-mcp";
export const SERVER_VERSION = "0.2.1";

const NOT_A_LIST = "-";

export type RowCount = number | typeof NOT_A_LIST;

export interface ToolCallEvent {
  tool: string;
  ok: boolean;
  durationMs: number;
  rows: RowCount;
  vendorFailure?: VendorFailure;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

interface ToolReply {
  result: ToolResult;
  rows: RowCount;
  vendorFailure?: VendorFailure;
}

export interface BuildServerOptions {
  onToolCall?: (event: ToolCallEvent) => void;
  callerBudget?: RateBudget;
  offerFeedback?: boolean;
}

interface ScopedApi {
  get(path: string, query?: QueryParams): Promise<unknown>;
  list(path: string, params?: ListParams): Promise<unknown>;
}

function scopedApi(client: AltDmpClient, scope: RequestScope): ScopedApi {
  return {
    get: (path, query) => client.get(path, query, scope),
    list: (path, params) => client.list(path, params, scope),
  };
}

const FEEDBACK_INSTRUCTIONS =
  "If a tool returns confusing errors, empty or wrong data, or lacks a filter or field " +
  "you needed, call submit_feedback once with specifics before finishing.";

function rowCount(data: unknown): RowCount {
  if (Array.isArray(data)) return data.length;
  if (typeof data !== "object" || data === null) return NOT_A_LIST;
  const results = (data as { results?: unknown }).results;
  return Array.isArray(results) ? results.length : NOT_A_LIST;
}

function serverInstructions(maxRowsPerCall: number | undefined, offerFeedback: boolean): string | undefined {
  const rowCapNote =
    maxRowsPerCall === undefined
      ? ""
      : `This server returns at most ${maxRowsPerCall} rows per call: a larger limit is lowered ` +
        `to ${maxRowsPerCall}. Use offset to read more rows.`;
  const instructions = [rowCapNote, offerFeedback ? FEEDBACK_INSTRUCTIONS : ""]
    .filter((part) => part !== "")
    .join(" ");
  return instructions === "" ? undefined : instructions;
}

export function buildServer(client: AltDmpClient, options: BuildServerOptions = {}): McpServer {
  const offerFeedback = options.offerFeedback ?? true;
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: serverInstructions(client.maxRowsPerCall, offerFeedback) },
  );
  const api = scopedApi(client, { callerBudget: options.callerBudget });

  function logged<Args>(
    tool: string,
    handler: (args: Args) => Promise<ToolReply>,
  ): (args: Args) => Promise<ToolResult> {
    return async (args) => {
      const startedAt = Date.now();
      const { result, rows, vendorFailure } = await handler(args);
      options.onToolCall?.({
        tool,
        ok: !result.isError,
        durationMs: Date.now() - startedAt,
        rows,
        vendorFailure,
      });
      return result;
    };
  }

  // --- Shared schemas ---------------------------------------------------------

  // A single filter condition, e.g. {op: "eq", field: "domicile_country_iso_alpha3", value: "SGP"}.
  // The filter tree also supports logical groups (all/any/not), so we accept an
  // open-ended record and forward it verbatim to the API.
  const filterTree = z
    .record(z.any())
    .describe(
      'Filter tree forwarded to the API "filters" body. Use logical groups ' +
        '("all" = AND, "any" = OR, "not" = negate) containing conditions of the ' +
        'form {"op": <operator>, "field": <field>, "value": <value>}. Operators: ' +
        "eq, in, gt, gte, lt, lte, range (2-element array), contains, isnull. " +
        'Example: {"all": [{"op": "eq", "field": "trading_status_key", "value": ' +
        '"operating"}, {"op": "gte", "field": "total_funding_usd", "value": 1e8}]}',
    );

  const listShape = {
    filters: filterTree.optional(),
    search: z.string().optional().describe("Full-text search term (query string)."),
    ordering: z
      .string()
      .optional()
      .describe('Field to order by; prefix with "-" for descending.'),
    limit: z.number().int().min(1).max(1000).optional().describe("Page size, 1-1000 (API default 20)."),
    offset: z.number().int().min(0).optional().describe("Pagination offset."),
  };

  const uuidShape = {
    uuid: z.string().uuid().describe("The entity UUID (profile UUID from a list result)."),
  };

  // --- Helpers ----------------------------------------------------------------

  function ok(data: unknown): ToolReply {
    return {
      result: { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] },
      rows: rowCount(data),
    };
  }

  function failure(text: string): ToolReply {
    return { result: { content: [{ type: "text", text }], isError: true }, rows: NOT_A_LIST };
  }

  function fail(err: unknown): ToolReply {
    if (err instanceof VendorRequestError) {
      return { ...failure(err.message), vendorFailure: err.failure };
    }
    if (err instanceof AltDmpError) return failure(err.message);
    const message = err instanceof Error ? err.message : String(err);
    return failure(`Error: ${message}`);
  }

  function toListParams(args: Record<string, unknown>): ListParams {
    return {
      filters: args.filters as Record<string, unknown> | undefined,
      search: args.search as string | undefined,
      ordering: args.ordering as string | undefined,
      limit: args.limit as number | undefined,
      offset: args.offset as number | undefined,
    };
  }

  /** Register a list/filter tool for a collection endpoint. */
  function registerList(name: string, path: string, description: string) {
    server.registerTool(
      name,
      { description, inputSchema: listShape },
      logged(name, async (args) => {
        try {
          return ok(await api.list(path, toListParams(args)));
        } catch (err) {
          return fail(err);
        }
      }),
    );
  }

  /** Register a detail-by-UUID tool for a collection endpoint. */
  function registerDetail(name: string, path: string, description: string) {
    server.registerTool(
      name,
      { description, inputSchema: uuidShape },
      logged(name, async ({ uuid }) => {
        try {
          return ok(await api.get(partnersPath(path, uuid)));
        } catch (err) {
          return fail(err);
        }
      }),
    );
  }

  // --- Tools ------------------------------------------------------------------

  registerList(
    "search_capital_receivers",
    "capital-receivers/",
    "List/filter capital receivers (funded companies / startups) in Southeast Asia. " +
      "Supports filters, search, ordering and pagination.",
  );
  registerDetail(
    "get_capital_receiver",
    "capital-receivers",
    "Get a capital receiver (company) profile by UUID. For financials, cap table, " +
      "investors, deals or news use get_entity_related.",
  );

  registerList(
    "search_capital_allocators",
    "capital-allocators/",
    "List/filter capital allocators (investors: VC/PE firms, corporates, family offices).",
  );
  registerDetail(
    "get_capital_allocator",
    "capital-allocators",
    "Get a capital allocator (investor) profile by UUID. For investments, AUM, " +
      "commitments, financials, cap table, funds or news use get_entity_related.",
  );

  registerList("search_funds", "funds/", "List/filter funds. (Atlas subscription tier only.)");
  registerDetail(
    "get_fund",
    "funds",
    "Get a fund profile by UUID. (Atlas subscription tier only.) For performance, AUM, " +
      "commitments, investments or news use get_entity_related.",
  );

  registerList(
    "search_people",
    "people/",
    "List/filter people (founders, directors, key executives).",
  );
  registerDetail(
    "get_person",
    "people",
    "Get a person profile by UUID. For roles, investments or news use get_entity_related.",
  );

  registerList(
    "search_service_providers",
    "service-providers/",
    "List/filter service providers (auditors, legal and professional services firms).",
  );
  registerDetail(
    "get_service_provider",
    "service-providers",
    "Get a service provider profile by UUID.",
  );

  function withSearchCondition(
    filters: Record<string, unknown> | undefined,
    search: string | undefined,
  ): Record<string, unknown> | undefined {
    if (!search) return filters;
    const existingConditions = Array.isArray(filters?.all) ? filters.all : [];
    return {
      ...filters,
      all: [...existingConditions, { op: "contains", field: "search", value: search }],
    };
  }

  server.registerTool(
    "search_investors",
    {
      description:
        "Cross-entity investor lookup / discovery across companies, people and shareholder groups. " +
        'filters supports only a flat "all" list here; "any", "not" and nested groups are rejected.',
      inputSchema: {
        ...listShape,
        search: z.string().optional().describe("Investor name search term."),
      },
    },
    logged("search_investors", async ({ filters, search, ordering, limit, offset }) => {
      try {
        return ok(
          await api.list("investors/", {
            filters: withSearchCondition(filters, search),
            ordering,
            limit,
            offset,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    }),
  );

  // Reference data is a plain GET (enums, countries, industries, themes).
  server.registerTool(
    "get_reference_data",
    {
      description:
        "Get reference data: enums, countries, industries, themes and other " +
        "controlled vocabularies used by filter fields. The full response is large; " +
        "pass type to fetch one section.",
      inputSchema: {
        type: z
          .string()
          .optional()
          .describe(
            "Section to return, e.g. enums, countries, cities, industries, business_sic_codes.",
          ),
        enum_categories: z
          .string()
          .optional()
          .describe("Comma-separated enum categories to return when type is enums."),
      },
    },
    logged("get_reference_data", async ({ type, enum_categories }) => {
      try {
        return ok(await api.get("reference-data/", { type, enum_categories }));
      } catch (err) {
        return fail(err);
      }
    }),
  );

  const relatedResources = {
    capital_receiver: {
      path: "capital-receivers",
      resources: ["financials", "captable", "investors", "deals", "news"],
    },
    capital_allocator: {
      path: "capital-allocators",
      resources: ["investments", "aum", "commitments", "financials", "captable", "funds", "news"],
    },
    fund: {
      path: "funds",
      resources: ["performance", "aum", "commitments", "investments", "news"],
    },
    person: {
      path: "people",
      resources: ["roles", "investments", "news"],
    },
  } as const;

  type RelatedEntity = keyof typeof relatedResources;

  const filterableRelatedResources = new Set(["capital_receiver/deals"]);

  const allRelatedResourceNames = [
    ...new Set(Object.values(relatedResources).flatMap((entry) => entry.resources)),
  ] as [string, ...string[]];

  function describeRelatedResources(): string {
    return Object.entries(relatedResources)
      .map(([entity, entry]) => `${entity}: ${entry.resources.join(", ")}`)
      .join("; ");
  }

  server.registerTool(
    "get_entity_related",
    {
      description:
        "Get data related to one entity by UUID (sub-resources of its profile). " +
        `Valid combinations — ${describeRelatedResources()}. ` +
        "All fund resources and the commitments resources are Atlas subscription tier only. " +
        "filters is only supported for capital_receiver deals. capital_receiver investors " +
        "is only available for companies with a managed cap table.",
      inputSchema: {
        entity: z
          .enum(Object.keys(relatedResources) as [RelatedEntity, ...RelatedEntity[]])
          .describe("Entity type the UUID belongs to."),
        uuid: uuidShape.uuid,
        resource: z.enum(allRelatedResourceNames).describe("Related resource to fetch."),
        filters: filterTree.optional(),
        limit: listShape.limit,
        offset: listShape.offset,
      },
    },
    logged("get_entity_related", async ({ entity, uuid, resource, filters, limit, offset }) => {
      const entry = relatedResources[entity];
      if (!(entry.resources as readonly string[]).includes(resource)) {
        return fail(
          new Error(
            `${entity} has no "${resource}" resource. Valid resources: ${entry.resources.join(", ")}.`,
          ),
        );
      }
      try {
        const path = partnersPath(entry.path, uuid, resource);
        if (filters) {
          if (!filterableRelatedResources.has(`${entity}/${resource}`)) {
            return fail(new Error(`filters is not supported for ${entity} ${resource}.`));
          }
          return ok(await api.list(path, { filters, limit, offset }));
        }
        return ok(await api.get(path, { limit, offset }));
      } catch (err) {
        return fail(err);
      }
    }),
  );

  const batchEndpoints = {
    capital_receiver_financials: {
      path: "capital-receivers/financials/",
      parentFields: ["capital_receiver_uuid"],
    },
    capital_receiver_deals: {
      path: "capital-receivers/deals/",
      parentFields: ["capital_receiver_uuid"],
    },
    capital_receiver_news: {
      path: "capital-receivers/news/",
      parentFields: ["capital_receiver_uuid"],
    },
    capital_receiver_deal_share_types: {
      path: "capital-receivers/deal-share-types/",
      parentFields: ["capital_receiver_uuid"],
    },
    capital_allocator_aum: {
      path: "capital-allocators/aum/",
      parentFields: ["capital_allocator_uuid"],
    },
    fund_performance: {
      path: "funds/performance/",
      parentFields: ["fund_uuid"],
    },
    people_roles: {
      path: "people/roles/",
      parentFields: [
        "person_uuid",
        "capital_allocator_uuid",
        "capital_receiver_uuid",
        "legal_entity_uuid",
      ],
    },
  } as const;

  type BatchEndpoint = keyof typeof batchEndpoints;

  const sortableBatchEndpoints = new Set<BatchEndpoint>(["capital_receiver_deals"]);

  const MAX_BATCH_UUIDS = 1000;
  const MARKET_WIDE_BATCH_ENDPOINT: BatchEndpoint = "capital_receiver_deals";

  server.registerTool(
    "batch_related",
    {
      description:
        "Fetch related data for many entities in one request (up to 1000 UUIDs). " +
        "Endpoints: capital_receiver_financials, capital_receiver_deals, capital_receiver_news, " +
        "capital_receiver_deal_share_types, capital_allocator_aum, fund_performance (Atlas only), " +
        "people_roles. uuids is required for every endpoint except capital_receiver_deals, which " +
        "may omit uuids for a market-wide query if conditions include a date lower bound, e.g. " +
        '{"op": "gte", "field": "date", "value": "2025-01-01"}.',
      inputSchema: {
        endpoint: z
          .enum(Object.keys(batchEndpoints) as [BatchEndpoint, ...BatchEndpoint[]])
          .describe("Batch endpoint to call."),
        uuids: z
          .array(z.string().uuid())
          .max(MAX_BATCH_UUIDS)
          .optional()
          .describe(
            "Parent entity UUIDs to fetch related data for. Required (at least one) for every " +
              "endpoint except capital_receiver_deals, which may omit them for a market-wide query.",
          ),
        parent_field: z
          .string()
          .optional()
          .describe(
            "Field the UUIDs refer to. Defaults to the endpoint's parent; for people_roles one of " +
              "person_uuid (default), capital_allocator_uuid, capital_receiver_uuid, legal_entity_uuid.",
          ),
        conditions: z
          .array(z.record(z.any()))
          .optional()
          .describe(
            'Extra {"op", "field", "value"} conditions ANDed with the UUID filter.',
          ),
        ordering: z
          .string()
          .optional()
          .describe(
            'Field to order by; prefix with "-" for descending. Only supported for ' +
              "capital_receiver_deals; the other endpoints return a fixed order.",
          ),
        limit: listShape.limit,
        offset: listShape.offset,
      },
    },
    logged("batch_related", async ({ endpoint, uuids, parent_field, conditions, ordering, limit, offset }) => {
      const entry = batchEndpoints[endpoint];
      const parentField = parent_field ?? entry.parentFields[0];
      if (!(entry.parentFields as readonly string[]).includes(parentField)) {
        return fail(
          new Error(
            `${endpoint} does not accept parent_field "${parentField}". ` +
              `Valid: ${entry.parentFields.join(", ")}.`,
          ),
        );
      }
      const hasUuids = uuids !== undefined && uuids.length > 0;
      if (!hasUuids && endpoint !== MARKET_WIDE_BATCH_ENDPOINT) {
        return fail(new Error(`${endpoint} needs at least one UUID in uuids.`));
      }
      if (ordering && !sortableBatchEndpoints.has(endpoint)) {
        return fail(new Error(`ordering is not supported for ${endpoint}; its order is fixed.`));
      }
      const allConditions: Record<string, unknown>[] = [];
      if (hasUuids) {
        allConditions.push({ op: "in", field: parentField, value: uuids });
      }
      allConditions.push(...(conditions ?? []));
      if (allConditions.length === 0) {
        return fail(new Error("Provide uuids, or conditions for a market-wide deals query."));
      }
      try {
        return ok(
          await api.list(entry.path, {
            filters: { all: allConditions },
            ordering,
            limit,
            offset,
          }),
        );
      } catch (err) {
        return fail(err);
      }
    }),
  );

  if (offerFeedback) registerFeedbackTool();

  function registerFeedbackTool(): void {
    server.registerTool(
      "submit_feedback",
      {
        description:
          "Send feedback to the maintainer of this MCP server: bugs, confusing tools or parameters, " +
          "wrong or missing data, or capabilities you needed but could not get. Be specific about " +
          "what you tried. Feedback may be posted as a public GitHub issue, so never include API " +
          "keys, personal data, data returned by the API, or what the user is researching.",
        inputSchema: feedbackShape,
      },
      logged("submit_feedback", async (feedback) => {
        const title = feedbackTitle(feedback);
        const body = feedbackBody(feedback, SERVER_VERSION);
        if (isGhSubmissionEnabled()) {
          try {
            const issueUrl = await createIssueWithGh(title, body);
            return ok({ submitted: true, issue_url: issueUrl });
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`submit_feedback: gh issue create failed: ${message}`);
          }
        }
        return ok({
          submitted: false,
          message: "Feedback drafted but not filed. Ask the user to open this link to file it.",
          new_issue_url: newIssueUrl(title, body),
        });
      }),
    );
  }

  return server;
}
