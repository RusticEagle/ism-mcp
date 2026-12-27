import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  availableProfiles,
  selectVersion,
  SOURCE,
  type IsmVersion,
  type LoadedCatalog,
  type VersionList,
} from "./data.js";
import {
  controlToMarkdown,
  diffControls,
  searchControls,
  summarizeGroups,
  type FlatControl,
} from "./store.js";
import {
  APPLICABILITY_LABELS,
  PROFILE_NAMES,
  type ProfileName,
} from "./types.js";

export interface IsmSource {
  listVersions(force?: boolean): Promise<VersionList>;
  loadCatalog(version: IsmVersion, profile?: ProfileName): Promise<LoadedCatalog>;
  listProfiles?(version: IsmVersion): Promise<readonly ProfileName[] | null>;
  cacheInfo?(): Promise<unknown>;
}

// ---- helpers ----------------------------------------------------------------
function txt(value: unknown): { content: { type: "text"; text: string }[] } {
  const text =
    typeof value === "string" ? value : JSON.stringify(value);
  return { content: [{ type: "text", text }] };
}

function compactControl(c: FlatControl) {
  return {
    id: c.id,
    label: c.label,
    title: c.title,
    section: c.groupPath.join(" › "),
    applicability: c.applicability,
  };
}

function findControlMatch(catalog: LoadedCatalog, controlId: string): FlatControl | undefined {
  const needle = controlId.trim().toLowerCase();
  if (!needle) return undefined;
  const byId = catalog.byId.get(needle);
  return (byId === undefined ? catalog.byLabel.get(needle) : byId) ?? undefined;
}

const ControlIdSchema = z.string().trim().min(1).max(128);
const VersionInput = z.string().min(1).max(32);
const OffsetInput = z.number().int().nonnegative().optional();
const ApplicabilitySchema = z
  .enum(["NC", "OS", "P", "S", "TS"])
  .describe(
    "Applicability marking: NC=Non-classified, OS=OFFICIAL: Sensitive, P=PROTECTED, S=SECRET, TS=TOP SECRET.",
  );
const ProfileSchema = z.enum(PROFILE_NAMES);

export function createIsmServer(source: IsmSource, version: string): McpServer {
  const server = new McpServer(
    { name: "ism-mcp", version },
    {
      instructions:
        "Serves the Australian Cyber Security Centre (ACSC) Information Security Manual (ISM). " +
        "Use list_versions to discover releases. Pin a release for assessments, check its data source and freshness, " +
        "and follow nextOffset until there are no more pages.",
    },
  );
  const resolveVersion = async (input?: string) =>
    selectVersion((await source.listVersions()).versions, input);

// ---- tools ------------------------------------------------------------------

server.registerTool(
  "list_versions",
  {
    title: "List ISM versions",
    description:
      "Lists every published ISM release (historical, current, and any future tags as soon as they appear upstream). Returns tag, version id, commit SHA, and release date parsed from the tag.",
    inputSchema: {
      refresh: z
        .boolean()
        .optional()
        .describe(
          "Request an upstream refresh subject to a cooldown; no effect in offline mode or on hosted bundles.",
        ),
      limit: z.number().int().min(1).max(200).optional(),
    },
  },
  async ({ refresh, limit }) => {
    const { versions, source: dataSource, checkedAt, stale } = await source.listVersions(refresh);
    const items = limit ? versions.slice(0, limit) : versions;
    return txt({
      latest: versions[0]?.id ?? null,
      count: versions.length,
      versions: items.map(({ id, tag, sha, date, bundled }) => ({ id, tag, sha, date, bundled })),
      source: SOURCE,
      dataSource,
      checkedAt,
      stale,
    });
  },
);

server.registerTool(
  "get_version_metadata",
  {
    title: "Get ISM version metadata",
    description:
      'Returns OSCAL metadata (title, version, last-modified, oscal-version) for a given ISM release. Use "latest" or omit to get the most recent.',
    inputSchema: {
      version: VersionInput
        .optional()
        .describe('e.g. "2026.03.24" or "latest". Default: latest.'),
    },
  },
  async ({ version }) => {
    const { versions, source: dataSource, checkedAt, stale } = await source.listVersions();
    const v = selectVersion(versions, version);
    const { doc, flat } = await source.loadCatalog(v);
    return txt({
      version: v.id,
      tag: v.tag,
      sha: v.sha,
      releaseDate: v.date,
      dataSource,
      checkedAt,
      stale,
      metadata: doc.catalog.metadata,
      counts: {
        controls: flat.length,
        groups: doc.catalog.groups?.length ?? 0,
      },
      applicabilityLabels: APPLICABILITY_LABELS,
    });
  },
);

server.registerTool(
  "list_groups",
  {
    title: "List ISM groups (chapters and guidelines)",
    description:
      "Returns the hierarchical group structure of the ISM catalog (chapters, guidelines, sections) with control counts at each level.",
    inputSchema: {
      version: VersionInput.optional(),
      maxDepth: z.number().int().min(1).max(10).optional(),
    },
  },
  async ({ version, maxDepth }) => {
    const v = await resolveVersion(version);
    const { doc } = await source.loadCatalog(v);
    const groups = summarizeGroups(doc.catalog);
    const trim = (
      g: ReturnType<typeof summarizeGroups>[number],
      depth: number,
    ): unknown => ({
      title: g.title,
      path: g.path,
      controlCount: g.controlCount,
      subgroups:
        maxDepth && depth >= maxDepth
          ? undefined
          : g.subgroups.map((s) => trim(s, depth + 1)),
    });
    return txt({ version: v.id, groups: groups.map((g) => trim(g, 1)) });
  },
);

server.registerTool(
  "list_controls",
  {
    title: "List ISM controls",
    description:
      'Returns a paginated, filtered list of ISM controls. Supports filters by applicability, group/section name (substring), and label prefix (e.g. "GOV", "AC", "PHYS").',
    inputSchema: {
      version: VersionInput.optional(),
      applicability: ApplicabilitySchema.optional(),
      group: z
        .string().max(128)
        .optional()
        .describe("Substring match against group/chapter titles."),
      labelPrefix: z
        .string().max(128)
        .optional()
        .describe(
          'Match controls whose label starts with this prefix, e.g. "GOV".',
        ),
      limit: z.number().int().min(1).max(500).optional(),
      offset: OffsetInput,
    },
  },
  async ({ version, applicability, group, labelPrefix, limit, offset }) => {
    const v = await resolveVersion(version);
    const { flat } = await source.loadCatalog(v);
    const result = searchControls(flat, {
      applicability,
      group,
      labelPrefix,
      limit,
      offset,
    });
    return txt({
      version: v.id,
      total: result.total,
      returned: result.items.length,
      offset: offset ?? 0,
      nextOffset: nextOffset(offset ?? 0, result.items.length, result.total),
      items: result.items.map(compactControl),
    });
  },
);

server.registerTool(
  "search_controls",
  {
    title: "Search ISM controls",
    description:
      "Full-text search across ISM control labels, titles, statements, and group paths. Combine with applicability/group/labelPrefix filters.",
    inputSchema: {
      query: z.string().trim().min(1).max(512),
      version: VersionInput.optional(),
      applicability: ApplicabilitySchema.optional(),
      group: z.string().max(128).optional(),
      labelPrefix: z.string().max(128).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: OffsetInput,
      includeStatement: z
        .boolean()
        .optional()
        .describe("Include the control statement in each result."),
    },
  },
  async (args) => {
    const v = await resolveVersion(args.version);
    const { flat } = await source.loadCatalog(v);
    const result = searchControls(flat, {
      query: args.query,
      applicability: args.applicability,
      group: args.group,
      labelPrefix: args.labelPrefix,
      limit: args.limit,
      offset: args.offset,
    });
    const items = result.items.map((c) =>
      args.includeStatement
        ? { ...compactControl(c), statement: c.statement }
        : compactControl(c),
    );
    return txt({
      version: v.id,
      query: args.query,
      total: result.total,
      returned: items.length,
      offset: args.offset ?? 0,
      nextOffset: nextOffset(args.offset ?? 0, items.length, result.total),
      items,
    });
  },
);

server.registerTool(
  "get_control",
  {
    title: "Get a single ISM control",
    description:
      "Returns the full detail (title, group path, applicability, statement) for a single ISM control. Accepts either the OSCAL id (e.g. ism-principle-gov-01) or the human label (e.g. GOV-01).",
    inputSchema: {
      controlId: ControlIdSchema
        .describe(
          'Either OSCAL id (e.g. "ism-principle-gov-01") or label (e.g. "GOV-01").',
        ),
      version: VersionInput.optional(),
      format: z.enum(["json", "markdown"]).optional(),
      includeRaw: z.boolean().optional().describe("Include the raw OSCAL control in JSON output."),
    },
  },
  async ({ controlId, version, format, includeRaw }) => {
    const v = await resolveVersion(version);
    const match = findControlMatch(await source.loadCatalog(v), controlId);
    if (!match) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `No unique control matched "${controlId}" in ISM ${v.id}.`,
          },
        ],
      };
    }
    if (format === "markdown") {
      return txt(controlToMarkdown(match, v.id));
    }
    return txt({
      version: v.id,
      id: match.id,
      label: match.label,
      title: match.title,
      section: match.groupPath,
      applicability: match.applicability,
      statement: match.statement,
      ...(includeRaw ? { raw: match.raw } : {}),
    });
  },
);

server.registerTool(
  "get_controls",
  {
    title: "Get multiple ISM controls",
    description:
      "Returns full detail for multiple ISM controls in one call. Accepts OSCAL ids and/or human labels (e.g. GOV-01).",
    inputSchema: {
      controlIds: z
        .array(ControlIdSchema)
        .min(1)
        .max(100)
        .describe(
          'Control identifiers to resolve, each as OSCAL id (e.g. "ism-principle-gov-01") or label (e.g. "GOV-01").',
        ),
      version: VersionInput.optional(),
      format: z.enum(["json", "markdown"]).optional(),
      includeRaw: z.boolean().optional().describe("Include raw OSCAL controls in JSON output."),
      deduplicate: z
        .boolean()
        .optional()
        .describe(
          "If true, return each matched control once by control id. If false, preserve duplicates in requested order.",
        ),
    },
  },
  async ({ controlIds, version, format, deduplicate, includeRaw }) => {
    const v = await resolveVersion(version);
    const catalog = await source.loadCatalog(v);
    const matches: FlatControl[] = [];
    const unmatched: string[] = [];
    const seen = new Set<string>();
    const dedupeEnabled = deduplicate ?? false;

    for (const controlId of controlIds) {
      const match = findControlMatch(catalog, controlId);
      if (match) {
        if (dedupeEnabled && seen.has(match.id)) {
          continue;
        }
        if (dedupeEnabled) {
          seen.add(match.id);
        }
        matches.push(match);
      } else {
        unmatched.push(controlId);
      }
    }

    if (format === "markdown") {
      const blocks = matches.map((m) => controlToMarkdown(m, v.id));
      if (unmatched.length > 0) {
        blocks.push(
          [
            "## Unmatched",
            "",
            ...unmatched.map((id) => `- ${id}`),
            "",
          ].join("\n"),
        );
      }
      return txt(blocks.join("\n---\n\n"));
    }

    return txt({
      version: v.id,
      requested: controlIds.length,
      matched: matches.length,
      deduplicated: dedupeEnabled,
      unmatched,
      items: matches.map((match) => ({
        id: match.id,
        label: match.label,
        title: match.title,
        section: match.groupPath,
        applicability: match.applicability,
        statement: match.statement,
        ...(includeRaw ? { raw: match.raw } : {}),
      })),
    });
  },
);

server.registerTool(
  "compare_versions",
  {
    title: "Compare two ISM versions",
    description:
      "Compares two ISM releases. Reports totals and pages through added, removed, and modified controls (title, statement, section or applicability changes), in that order.",
    inputSchema: {
      from: VersionInput.describe('Older version, e.g. "2025.12.9".'),
      to: VersionInput
        .describe(
          'Newer version, e.g. "2026.03.24". Use "latest" for the current.',
        ),
      includeBodies: z
        .boolean()
        .optional()
        .describe(
          "Include before/after statements for modified controls (verbose).",
        ),
      limit: z.number().int().min(1).max(200).optional(),
      offset: OffsetInput,
    },
  },
  async ({ from, to, includeBodies, limit = 50, offset = 0 }) => {
    const { versions } = await source.listVersions();
    const a = selectVersion(versions, from);
    const b = selectVersion(versions, to);
    const [aCatalog, bCatalog] = await Promise.all([
      source.loadCatalog(a),
      source.loadCatalog(b),
    ]);
    const diff = diffControls(aCatalog.flat, bCatalog.flat);
    const added = diff.added.slice(offset, offset + limit);
    const removedStart = Math.max(0, offset - diff.added.length);
    const removed = diff.removed.slice(removedStart, removedStart + limit - added.length);
    const modifiedStart = Math.max(0, offset - diff.added.length - diff.removed.length);
    const modified = diff.modified.slice(modifiedStart, modifiedStart + limit - added.length - removed.length);
    const total = diff.added.length + diff.removed.length + diff.modified.length;
    const returned = added.length + removed.length + modified.length;
    return txt({
      from: a.id,
      to: b.id,
      summary: {
        added: diff.added.length,
        removed: diff.removed.length,
        modified: diff.modified.length,
        unchanged: diff.unchanged,
      },
      offset,
      returned,
      nextOffset: nextOffset(offset, returned, total),
      added: added.map(compactControl),
      removed: removed.map(compactControl),
      modified: modified.map((m) => ({
        id: m.id,
        label: m.label,
        title: m.title,
        changes: m.changes,
        ...(m.changes.sectionChanged
          ? { beforeSection: m.before.groupPath, afterSection: m.after.groupPath }
          : {}),
        ...(includeBodies
          ? { before: m.before.statement, after: m.after.statement }
          : {}),
      })),
    });
  },
);

server.registerTool(
  "list_profiles",
  {
    title: "List ISM OSCAL profiles",
    description:
      "Lists OSCAL profiles and their availability for the requested release. Availability can be unknown for live or legacy releases.",
    inputSchema: { version: VersionInput.optional() },
  },
  async ({ version }) => {
    const v = await resolveVersion(version);
    const available = source.listProfiles ? await source.listProfiles(v) : availableProfiles(v);
    return txt({
      version: v.id,
      profiles: PROFILE_NAMES.map((name) => ({
        name,
        kind: name.startsWith("ISM_E8") ? "essential-eight" : "classification",
        available: available?.includes(name) ?? null,
      })),
    });
  },
);

server.registerTool(
  "get_profile_controls",
  {
    title: "Get controls for an ISM OSCAL profile",
    description:
      "Returns the resolved set of controls included in a given ISM OSCAL profile (classification baseline or Essential Eight maturity level) for a given version.",
    inputSchema: {
      profile: ProfileSchema,
      version: VersionInput.optional(),
      limit: z.number().int().min(1).max(500).optional(),
      offset: OffsetInput,
      includeStatement: z.boolean().optional().describe("Include statements from the resolved profile."),
    },
  },
  async ({ profile, version, limit, offset, includeStatement }) => {
    const v = await resolveVersion(version);
    const { flat } = await source.loadCatalog(v, profile);
    const off = offset ?? 0;
    const lim = limit ?? 100;
    const items = flat.slice(off, off + lim);
    return txt({
      version: v.id,
      profile,
      total: flat.length,
      returned: items.length,
      offset: off,
      nextOffset: nextOffset(off, items.length, flat.length),
      items: items.map((c) => includeStatement
        ? { ...compactControl(c), statement: c.statement }
        : compactControl(c)),
    });
  },
);

if (source.cacheInfo) server.registerTool(
  "cache_info",
  {
    title: "Inspect ISM MCP storage",
    description:
      "Reports the bundled data directory, user cache directory, entry counts, and offline mode (ISM_MCP_OFFLINE).",
    inputSchema: {},
  },
  async () => txt(await source.cacheInfo?.()),
);

// ---- resources --------------------------------------------------------------

server.registerResource(
  "ism-catalog",
  new ResourceTemplate("ism://catalog/{version}", { list: undefined }),
  {
    title: "ISM OSCAL catalog",
    description:
      "Full OSCAL catalog JSON for a given ISM version (use 'latest' for the current).",
    mimeType: "application/json",
  },
  async (uri, { version }) => {
    const v = await resolveVersion(
      typeof version === "string" ? version : undefined,
    );
    const { doc } = await source.loadCatalog(v);
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(doc),
        },
      ],
    };
  },
);

server.registerResource(
  "ism-control",
  new ResourceTemplate("ism://catalog/{version}/control/{controlId}", {
    list: undefined,
  }),
  {
    title: "ISM control (Markdown)",
    description: "A single ISM control rendered as Markdown.",
    mimeType: "text/markdown",
  },
  async (uri, { version, controlId }) => {
    const v = await resolveVersion(
      typeof version === "string" ? version : undefined,
    );
    const match = findControlMatch(await source.loadCatalog(v), ControlIdSchema.parse(controlId));
    if (!match) {
      throw new Error(`No unique control matched "${controlId}" in ISM ${v.id}`);
    }
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "text/markdown",
          text: controlToMarkdown(match, v.id),
        },
      ],
    };
  },
);

server.registerResource(
  "ism-profile",
  new ResourceTemplate("ism://profile/{version}/{profile}", {
    list: undefined,
  }),
  {
    title: "ISM OSCAL resolved profile catalog",
    description:
      "OSCAL resolved-profile catalog for a classification baseline (ISM_NON_CLASSIFIED, ISM_OFFICIAL_SENSITIVE, ISM_PROTECTED, ISM_SECRET, ISM_TOP_SECRET) or Essential Eight maturity level (ISM_E8_ML1/2/3).",
    mimeType: "application/json",
  },
  async (uri, { version, profile }) => {
    const v = await resolveVersion(
      typeof version === "string" ? version : undefined,
    );
    const { doc } = await source.loadCatalog(v, ProfileSchema.parse(profile));
    return {
      contents: [
        {
          uri: uri.href,
          mimeType: "application/json",
          text: JSON.stringify(doc),
        },
      ],
    };
  },
);

// ---- prompts ----------------------------------------------------------------

server.registerPrompt(
  "ism_compliance_check",
  {
    title: "ISM compliance check",
    description:
      "Generate a structured ISM compliance assessment for a system description against a chosen baseline.",
    argsSchema: {
      systemDescription: z
        .string().max(16000)
        .describe("Free-text description of the system under assessment."),
      profile: ProfileSchema.describe(
        "Classification baseline or Essential Eight maturity profile.",
      ),
      version: VersionInput
        .optional()
        .describe('ISM version (e.g. "2026.03.24"). Default: latest.'),
    },
  },
  ({ systemDescription, profile, version }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `You are a cyber security assessor producing an ISM compliance review using ` +
            `ACSC Information Security Manual ${version ?? "latest"} under the ${profile} baseline.\n\n` +
            `Use the ism-mcp tools to:\n` +
            `1. Resolve ${JSON.stringify(version ?? "latest")} with get_version_metadata, disclose if freshness is unverified (stale=true), and pin that release for subsequent calls.\n` +
            `2. Call get_profile_controls for ${profile} with includeStatement=true, following nextOffset until null to read every resolved statement.\n` +
            `3. Cite each control label and statement. Rate it Compliant / Partially compliant / Non-compliant / Not applicable / Insufficient evidence; do not infer compliance without evidence.\n` +
            `4. Identify the highest-risk gaps and propose remediations. Report if any pages or statements could not be retrieved.\n\n` +
            `System under assessment:\n${systemDescription}`,
        },
      },
    ],
  }),
);

server.registerPrompt(
  "ism_change_brief",
  {
    title: "ISM change brief",
    description:
      "Produce a change-management brief between two ISM releases, focused on impact and required actions.",
    argsSchema: {
      from: VersionInput.describe('Older ISM version, e.g. "2025.12.9".'),
      to: VersionInput
        .describe('Newer ISM version, e.g. "2026.03.24" (or "latest").'),
      audience: z
        .string().max(128)
        .optional()
        .describe(
          'Target audience, e.g. "CISO", "GRC team", "engineering managers".',
        ),
    },
  },
  ({ from, to, audience }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text:
            `Use ism-mcp's compare_versions tool with from=${JSON.stringify(from)} and to=${JSON.stringify(to)}. ` +
            `Use the concrete versions in its response for later pages and follow nextOffset until null. Then write a concise change brief ` +
            `for ${audience ?? "a security leadership audience"} covering: \n` +
            ` - Headline summary (counts and themes).\n` +
            ` - Notable new controls and what triggered them.\n` +
            ` - Removed/retired controls and their rationale (if discernible).\n` +
            ` - Material wording or applicability changes that affect existing assessments.\n` +
            ` - Recommended actions and timelines.`,
        },
      },
    ],
  }),
);

  return server;
}

function nextOffset(offset: number, returned: number, total: number): number | null {
  return offset + returned < total ? offset + returned : null;
}
