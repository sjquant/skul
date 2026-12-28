import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { resolveBundleDataDir } from "./state-layout";
import { listGlobalToolDefinitions, type ToolName } from "./tool-mapping";

/**
 * Bundle-root file holding MCP server declarations, as defined by the Agent
 * Plugins specification (https://agent-plugins.org/specification).
 */
export const MCP_CONFIG_FILE_NAME = "mcp.json";

const PLUGIN_ROOT_PLACEHOLDER = "${PLUGIN_ROOT}";
const PLUGIN_DATA_PLACEHOLDER = "${PLUGIN_DATA}";

export interface McpStdioServer {
  transport: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpRemoteServer {
  transport: "streamable-http" | "sse";
  url: string;
  headers?: Record<string, string>;
}

export type McpServer = McpStdioServer | McpRemoteServer;

export interface McpPluginPaths {
  /** Absolute path to the cached bundle directory, substituted for ${PLUGIN_ROOT}. */
  pluginRoot: string;
  /**
   * Absolute path to the bundle's persistent data directory, substituted for
   * ${PLUGIN_DATA}. Undefined where Skul has no data directory to offer, which
   * makes a bundle that uses the placeholder fail loudly instead of silently
   * pointing a server at the wrong location.
   */
  pluginData?: string;
}

/**
 * Builds the placeholder paths one bundle's MCP declarations expand against.
 *
 * `${PLUGIN_DATA}` is offered only where Skul has a library to derive it from,
 * so a bundle materialized without one fails loudly on the placeholder instead
 * of silently pointing a server at the wrong directory.
 */
export function resolveMcpPluginPaths(options: {
  bundleDir: string;
  libraryDir?: string;
}): McpPluginPaths {
  return {
    pluginRoot: options.bundleDir,
    ...(options.libraryDir
      ? {
          pluginData: resolveBundleDataDir({
            libraryDir: options.libraryDir,
            bundleDir: options.bundleDir,
          }),
        }
      : {}),
  };
}

/**
 * Per-tool differences in how MCP servers are spelled on disk.
 *
 * `serversKey` is the top-level object key. The two render functions produce one
 * server entry in the tool's own vocabulary, which diverges more than field
 * naming: some tools infer the transport from `command` versus `url` and reject
 * an unknown `type`, and OpenCode folds command and arguments into one array.
 */
interface McpConfigDialect {
  /**
   * How the file is edited. JSON documents are merged key-wise; TOML documents
   * are edited as a marker-delimited block appended at the end, because
   * re-serializing TOML would discard the comments and formatting of a
   * hand-maintained config.
   */
  format: "json" | "toml";
  /** Top-level JSON key, or the TOML table prefix such as `mcp_servers`. */
  serversKey: string;
  /** Parent of a nested JSON server map, such as ZCode's `mcp.servers`. */
  jsonParentKey?: string;
  renderStdio(
    server: McpStdioServer,
    pluginPaths: McpPluginPaths,
  ): Record<string, unknown>;
  renderRemote(server: McpRemoteServer): Record<string, unknown>;
}

/** Renders conventional stdio server fields shared by several tools. */
function renderConventionalStdio(
  server: McpStdioServer,
  pluginPaths: McpPluginPaths,
  type: string | null,
): Record<string, unknown> {
  return {
    ...(type ? { type } : {}),
    command: server.command,
    ...(server.args
      ? { args: server.args.map((arg) => expandPlaceholders(arg, pluginPaths)) }
      : {}),
    ...(server.env
      ? { env: expandPlaceholderValues(server.env, pluginPaths) }
      : {}),
    ...(server.cwd ? { cwd: expandPlaceholders(server.cwd, pluginPaths) } : {}),
  };
}

function renderConventionalRemote(
  server: McpRemoteServer,
  type: string | null,
): Record<string, unknown> {
  return {
    ...(type ? { type } : {}),
    url: server.url,
    ...(server.headers ? { headers: server.headers } : {}),
  };
}

const MCP_CONFIG_DIALECTS: Partial<Record<ToolName, McpConfigDialect>> = {
  "claude-code": {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, "stdio"),
    renderRemote: (server) =>
      renderConventionalRemote(
        server,
        server.transport === "sse" ? "sse" : "http",
      ),
  },
  cursor: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, "stdio"),
    // Cursor infers a remote server from `url` and documents no type for it.
    renderRemote: (server) => renderConventionalRemote(server, null),
  },
  copilot: {
    format: "json",
    serversKey: "mcpServers",
    // The Agent Host names a stdio server `local` and keys its servers under
    // `mcpServers` — not the `servers` that VS Code chat uses in its own
    // `.vscode/mcp.json`. `tools` gates which of a server's tools the agent may
    // call; every documented example opts into all of them.
    renderStdio: (server, paths) => ({
      ...renderConventionalStdio(server, paths, "local"),
      tools: ["*"],
    }),
    renderRemote: (server) => ({
      ...renderConventionalRemote(
        server,
        server.transport === "sse" ? "sse" : "http",
      ),
      tools: ["*"],
    }),
  },
  kiro: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) => renderConventionalRemote(server, null),
  },
  opencode: {
    format: "json",
    serversKey: "mcp",
    renderStdio: (server, paths) => ({
      type: "local",
      command: [
        server.command,
        ...(server.args ?? []).map((arg) => expandPlaceholders(arg, paths)),
      ],
      enabled: true,
      ...(server.env
        ? { environment: expandPlaceholderValues(server.env, paths) }
        : {}),
      ...(server.cwd ? { cwd: expandPlaceholders(server.cwd, paths) } : {}),
    }),
    renderRemote: (server) => ({
      type: "remote",
      url: server.url,
      enabled: true,
      ...(server.headers ? { headers: server.headers } : {}),
    }),
  },
  codex: {
    format: "toml",
    serversKey: "mcp_servers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) => ({
      url: server.url,
      ...(server.headers ? { http_headers: server.headers } : {}),
    }),
  },
  grok: {
    format: "toml",
    serversKey: "mcp_servers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) => renderConventionalRemote(server, null),
  },
  qwen: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) => ({
      [server.transport === "sse" ? "url" : "httpUrl"]: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
    }),
  },
  kimi: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) => ({
      ...(server.transport === "sse" ? { transport: "sse" } : {}),
      url: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
    }),
  },
  cline: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    renderRemote: (server) =>
      renderConventionalRemote(
        server,
        server.transport === "sse" ? "sse" : "streamableHttp",
      ),
  },
  zcode: {
    format: "json",
    serversKey: "servers",
    jsonParentKey: "mcp",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, "stdio"),
    renderRemote: (server) =>
      renderConventionalRemote(
        server,
        server.transport === "sse" ? "sse" : "http",
      ),
  },
  antigravity: {
    format: "json",
    serversKey: "mcpServers",
    renderStdio: (server, paths) =>
      renderConventionalStdio(server, paths, null),
    // Antigravity infers a remote server from its endpoint rather than a type,
    // and names that endpoint `serverUrl`: it rejects the `url` spelling every
    // other tool here uses.
    renderRemote: (server) => ({
      serverUrl: server.url,
      ...(server.headers ? { headers: server.headers } : {}),
    }),
  },
};

const TOML_BLOCK_BEGIN = "# >>> SKUL:MCP BEGIN — managed by skul, do not edit";
const TOML_BLOCK_END = "# <<< SKUL:MCP END";

/**
 * Names the tools whose MCP configuration a global install can write.
 *
 * A tool qualifies only when the global layout gives it a location and Skul
 * knows the dialect of that file — the same pair of conditions
 * `resolveMcpRepoRelPath` resolves against. Both halves of the skip note read
 * this one predicate so they cannot disagree about a tool.
 */
export function globalMcpCapableToolNames(): ToolName[] {
  return listGlobalToolDefinitions()
    .filter(
      (definition) =>
        definition.targets.mcp !== undefined &&
        supportsMcpConfig(definition.name),
    )
    .map((definition) => definition.name);
}

/** Returns true when the tool has a known MCP configuration file and dialect. */
export function supportsMcpConfig(toolName: ToolName): boolean {
  return toolName in MCP_CONFIG_DIALECTS;
}

/**
 * Parses an Agent Plugins `mcp.json` document into Skul's internal server shape.
 *
 * Invalid individual servers fail the whole parse rather than being skipped, so
 * a typo surfaces at `skul add` time instead of producing a silently incomplete
 * tool configuration.
 */
export function parseMcpConfig(input: unknown): Record<string, McpServer> {
  const document = expectRecord(input, MCP_CONFIG_FILE_NAME);
  const serversInput = expectRecord(document.mcpServers, "mcpServers");

  return Object.fromEntries(
    Object.entries(serversInput).map(([serverName, serverInput]) => [
      expectServerName(serverName),
      parseMcpServer(serverInput, `mcpServers.${serverName}`),
    ]),
  );
}

/**
 * Reads and parses a bundle's MCP declarations, naming the source file when the
 * document is malformed so the failure points at the bundle, not at Skul.
 */
export function readBundleMcpServers(options: {
  /** Absolute path to the declaration file, already checked by the caller. */
  sourceFile: string;
  /** Bundle-relative path, used to name the file in failures. */
  sourcePath: string;
}): Record<string, McpServer> {
  const { sourceFile, sourcePath } = options;
  let document: unknown;

  try {
    document = JSON.parse(fs.readFileSync(sourceFile, "utf8"));
  } catch (error) {
    throw new Error(
      `Invalid ${sourcePath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  return parseMcpConfig(document);
}

export type McpServerConflictAction = "keep-existing" | "use-bundle";

/** Refuses a second bundle claiming a server another bundle already owns. */
export function assertMcpServerConflictOwner(options: {
  serverName: string;
  ownerBundle: string;
  bundleName: string;
  configPath: string;
}): never {
  throw new Error(
    `MCP server "${options.serverName}" is declared by both ${options.ownerBundle} and ${options.bundleName} in ${options.configPath}.\nSkul will not let one bundle replace another's server: rename or remove one of those entries.`,
  );
}

export interface McpServerConflict {
  serverName: string;
  configPath: string;
  /** False when the existing TOML declaration cannot be safely replaced. */
  canUseBundle?: boolean;
}

export interface McpServerConflictResolution {
  action: McpServerConflictAction;
}

export type McpDisplacedServer =
  | { format: "json"; value: unknown }
  | { format: "toml"; content: string };

export type McpDisplacedServers = Record<string, McpDisplacedServer>;

export interface McpMergeResult {
  /** Full document text to write — JSON or TOML — including servers Skul does not own. */
  content: string;
  /** Server names Skul now owns in this file, recorded so removal can subtract them. */
  serverNames: string[];
  /** Server entries replaced by this bundle, restored when it is removed. */
  displacedServers: McpDisplacedServers;
}

/** Server entries in one tool's vocabulary, with plugin placeholders already expanded. */
export type RenderedMcpServers = Record<string, Record<string, unknown>>;

/**
 * Parses stored rendered servers back out of registry JSON.
 *
 * The registry is a trust boundary — the file is on disk and hand-editable — so
 * the shape is checked here, in the module that defines it, rather than being
 * re-described wherever it is read.
 */
export function parseRenderedMcpServers(
  input: string,
  label: string,
): RenderedMcpServers {
  let parsed: unknown;

  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error(`${label} must be JSON`);
  }

  const servers = expectRecord(parsed, label);

  for (const [serverName, server] of Object.entries(servers)) {
    expectRecord(server, `${label}.${serverName}`);
  }

  return servers as RenderedMcpServers;
}

/** Parses stored displaced server entries back out of registry JSON. */
export function parseMcpDisplacedServers(
  input: unknown,
  label: string,
): McpDisplacedServers {
  const record = expectRecord(input, label);

  return Object.fromEntries(
    Object.entries(record).map(([serverName, rawEntry]) => {
      const entry = expectRecord(rawEntry, `${label}.${serverName}`);

      if (entry.format === "json" && "value" in entry) {
        return [serverName, { format: "json", value: entry.value }];
      }

      if (entry.format === "toml" && typeof entry.content === "string") {
        return [serverName, { format: "toml", content: entry.content }];
      }

      throw new Error(
        `${label}.${serverName} must be a displaced JSON or TOML server entry`,
      );
    }),
  );
}

/**
 * Translates servers into one tool's vocabulary without writing them.
 *
 * Tracked-file shadows keep the result in the registry so a later refresh can
 * replay it onto a new committed base, at which point the bundle's cache
 * directory — and so the plugin placeholders — is no longer in hand.
 */
export function renderMcpServers(options: {
  toolName: ToolName;
  servers: Record<string, McpServer>;
  pluginPaths: McpPluginPaths;
}): RenderedMcpServers {
  const dialect = requireDialect(options.toolName);

  return Object.fromEntries(
    Object.entries(options.servers).map(([serverName, server]) => [
      serverName,
      server.transport === "stdio"
        ? dialect.renderStdio(server, options.pluginPaths)
        : dialect.renderRemote(server),
    ]),
  );
}

/** Lists servers this bundle would collide with unless it already owns them. */
function findMcpServerCollisions(options: {
  toolName: ToolName;
  renderedServers: RenderedMcpServers;
  existingContent?: string;
  ownedServerNames?: string[];
  configPath?: string;
}): string[] {
  const dialect = requireDialect(options.toolName);
  const label = describeConfig(options.toolName, options.configPath);
  const owned = new Set(options.ownedServerNames ?? []);
  const serverNames = Object.keys(options.renderedServers);

  if (dialect.format === "toml") {
    const { before, blockBody, after } = splitTomlBlock(
      options.existingContent ?? "",
    );
    const outsideBlock = `${before}\n${after}`;
    const blockTables = parseTomlBlockTables(blockBody, dialect.serversKey);
    const declarations = collectTomlServerDeclarations(
      outsideBlock,
      dialect.serversKey,
    );

    return serverNames.filter((serverName) =>
      isMcpServerCollision(
        owned.has(serverName),
        declarations.opaque ||
          declarations.names.has(serverName) ||
          Object.hasOwn(blockTables, serverName),
      ),
    );
  }

  const document = parseExistingDocument(options.existingContent, label);
  const container = readJsonServerContainer(document, dialect, label);
  const existingServers = readServersObject(container, dialect, label);

  return serverNames.filter((serverName) =>
    isMcpServerCollision(
      owned.has(serverName),
      Object.hasOwn(existingServers, serverName),
    ),
  );
}

/** Prompts for each colliding server in display order and returns chosen actions. */
export async function resolveMcpServerConflicts(options: {
  toolName: ToolName;
  renderedServers: RenderedMcpServers;
  existingContent?: string;
  ownedServerNames?: string[];
  configPath: string;
  resolveMcpServerConflict: (
    conflict: McpServerConflict,
  ) => Promise<McpServerConflictResolution>;
}): Promise<Record<string, McpServerConflictAction>> {
  const collisions = new Set(findMcpServerCollisions(options));
  const resolvedEntries: Array<[string, McpServerConflictAction]> = [];

  for (const serverName of Object.keys(options.renderedServers)) {
    if (!collisions.has(serverName)) {
      continue;
    }

    const canUseBundle = canUseBundleForMcpConflict({
      toolName: options.toolName,
      existingContent: options.existingContent,
      serverName,
    });
    const resolution = await options.resolveMcpServerConflict({
      serverName,
      configPath: options.configPath,
      ...(canUseBundle ? {} : { canUseBundle: false }),
    });
    resolvedEntries.push([serverName, resolution.action]);
  }

  return Object.fromEntries(resolvedEntries);
}

/** Whether the existing declaration can be replaced in place and restored. */
function canUseBundleForMcpConflict(options: {
  toolName: ToolName;
  existingContent?: string;
  serverName: string;
}): boolean {
  const dialect = requireDialect(options.toolName);

  if (dialect.format === "json") {
    return true;
  }

  const tablePrefix = dialect.serversKey;
  const { before, blockBody, after } = splitTomlBlock(
    options.existingContent ?? "",
  );
  const declarations = collectTomlServerDeclarations(
    `${before}\n${after}`,
    tablePrefix,
  );

  if (declarations.opaque) {
    return false;
  }

  const replacedBefore = replaceTomlServerTable({
    content: before,
    tablePrefix,
    serverName: options.serverName,
    replacement: "",
  });
  const replacedAfter = replacedBefore
    ? null
    : replaceTomlServerTable({
        content: after,
        tablePrefix,
        serverName: options.serverName,
        replacement: "",
      });

  if (replacedBefore || replacedAfter) {
    return !hasDisconnectedTomlServerSubtable({
      before,
      after,
      tablePrefix,
      serverName: options.serverName,
    });
  }

  if (declarations.names.has(options.serverName)) {
    return false;
  }

  return Object.hasOwn(
    parseTomlBlockTables(blockBody, tablePrefix),
    options.serverName,
  );
}

function isMcpServerCollision(owned: boolean, present: boolean): boolean {
  return present && !owned;
}

/** Merges already-translated server entries into a tool's configuration document. */
export function mergeRenderedMcpServers(options: {
  toolName: ToolName;
  renderedServers: RenderedMcpServers;
  existingContent?: string;
  /** Names this bundle already owns here, which it may overwrite on re-apply. */
  ownedServerNames?: string[];
  /** Choices for names that collide with sections this bundle does not own. */
  conflictResolutions?: Record<string, McpServerConflictAction>;
  /** Repo-relative path of the document, used to name it in failures. */
  configPath?: string;
}): McpMergeResult {
  const dialect = requireDialect(options.toolName);
  const label = describeConfig(options.toolName, options.configPath);
  const owned = new Set(options.ownedServerNames ?? []);

  if (dialect.format === "toml") {
    return mergeTomlBlock({
      existingContent: options.existingContent ?? "",
      tablePrefix: dialect.serversKey,
      rendered: options.renderedServers,
      owned,
      conflictResolutions: options.conflictResolutions,
      label,
    });
  }

  const document = parseExistingDocument(options.existingContent, label);
  const container = readJsonServerContainer(document, dialect, label);
  const existingServers = readServersObject(container, dialect, label);
  const effectiveEntries: Array<[string, RenderedMcpServers[string]]> = [];
  const displacedEntries: Array<[string, McpDisplacedServer]> = [];

  for (const [serverName, rendered] of Object.entries(
    options.renderedServers,
  )) {
    if (
      isMcpServerCollision(
        owned.has(serverName),
        Object.hasOwn(existingServers, serverName),
      )
    ) {
      const resolution = options.conflictResolutions?.[serverName];

      if (!resolution) {
        throw new Error(
          `MCP server "${serverName}" is already declared in ${label}.\nSkul will not replace a server it does not own: rename or remove that entry, or the one in the bundle.`,
        );
      }

      if (resolution === "keep-existing") {
        continue;
      }

      displacedEntries.push([
        serverName,
        { format: "json", value: existingServers[serverName] },
      ]);
    }

    effectiveEntries.push([serverName, rendered]);
  }

  const effectiveServers = Object.fromEntries(effectiveEntries);
  const displacedServers = Object.fromEntries(displacedEntries);

  if (
    Object.keys(options.renderedServers).length > 0 &&
    effectiveEntries.length === 0
  ) {
    return {
      content: options.existingContent ?? "",
      serverNames: [],
      displacedServers,
    };
  }

  return {
    content: formatDocument(
      setJsonServerContainer(document, dialect, {
        ...container,
        [dialect.serversKey]: {
          ...existingServers,
          ...effectiveServers,
        },
      }),
    ),
    serverNames: Object.keys(effectiveServers),
    displacedServers,
  };
}

/**
 * Names an MCP configuration document in an error message.
 *
 * The repo-relative path is the useful name — one bundle writes up to six of
 * these files — and the tool name is the fallback where no path is in hand.
 */
function describeConfig(toolName: ToolName, configPath?: string): string {
  return configPath ?? `the ${toolName} MCP configuration`;
}

/**
 * Rewrites the Skul-managed block of a TOML config and optionally replaces a
 * conflicting user table in place. Unrelated text stays unchanged.
 */
function mergeTomlBlock(options: {
  existingContent: string;
  tablePrefix: string;
  rendered: Record<string, Record<string, unknown>>;
  owned: Set<string>;
  conflictResolutions?: Record<string, McpServerConflictAction>;
  label: string;
}): McpMergeResult {
  const document = normalizeTomlLineEndings(options.existingContent);
  let { before, blockBody, after } = splitTomlBlock(document.content);
  const blockTables = parseTomlBlockTables(blockBody, options.tablePrefix);
  const declarations = collectTomlServerDeclarations(
    `${before}\n${after}`,
    options.tablePrefix,
  );
  const blockEntries: Array<[string, string]> = [];
  const displacedEntries: Array<[string, McpDisplacedServer]> = [];
  const serverNames: string[] = [];
  const resolveConflict = (serverName: string, missingMessage: string) => {
    const resolution = options.conflictResolutions?.[serverName];

    if (!resolution) {
      throw new Error(missingMessage);
    }

    return resolution;
  };
  const resolveOutsideConflict = (serverName: string) =>
    resolveConflict(
      serverName,
      `MCP server "${serverName}" is already declared in ${options.label} outside Skul's managed block.\nSkul will not create a duplicate [${options.tablePrefix}.${serverName}] table: rename or remove that entry, or the one in the bundle.`,
    );

  for (const [serverName, fields] of Object.entries(options.rendered)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(serverName)) {
      throw new Error(
        `MCP server name "${serverName}" cannot be written to a TOML configuration.\nUse only letters, digits, hyphens, underscores, and periods.`,
      );
    }

    if (declarations.opaque) {
      const opaqueMessage = `MCP configuration ${options.label} declares ${options.tablePrefix} as an inline table.\nSkul cannot safely inspect or update it; use [${options.tablePrefix}] or [${options.tablePrefix}.<name>] tables instead.`;

      if (resolveConflict(serverName, opaqueMessage) === "keep-existing") {
        continue;
      }

      throw new Error(opaqueMessage);
    }

    const owned = options.owned.has(serverName);
    const renderedTable = renderTomlTable(
      options.tablePrefix,
      serverName,
      fields,
    );
    const replacedBefore = replaceTomlServerTable({
      content: before,
      tablePrefix: options.tablePrefix,
      serverName,
      replacement: renderedTable,
    });
    const replacedAfter = replacedBefore
      ? null
      : replaceTomlServerTable({
          content: after,
          tablePrefix: options.tablePrefix,
          serverName,
          replacement: renderedTable,
        });
    const replacedOutside = replacedBefore ?? replacedAfter;

    if (replacedOutside) {
      if (!owned) {
        const resolution = resolveOutsideConflict(serverName);

        if (resolution === "keep-existing") {
          continue;
        }

        displacedEntries.push([
          serverName,
          { format: "toml", content: replacedOutside.previous },
        ]);
      }

      if (
        hasDisconnectedTomlServerSubtable({
          before,
          after,
          tablePrefix: options.tablePrefix,
          serverName,
        })
      ) {
        throw new Error(
          `MCP server "${serverName}" has subtables separated from its main table in ${options.label}.\nSkul cannot safely replace it; move the subtables next to [${options.tablePrefix}.${serverName}] or choose keep-existing.`,
        );
      }

      if (replacedBefore) {
        before = replacedBefore.content;
      } else {
        after = replacedOutside.content;
      }

      delete blockTables[serverName];
      serverNames.push(serverName);
      continue;
    }

    if (declarations.names.has(serverName)) {
      if (!owned) {
        const resolution = resolveOutsideConflict(serverName);

        if (resolution === "keep-existing") {
          continue;
        }
      }

      throw new Error(
        `MCP server "${serverName}" is declared in ${options.label} in a form Skul cannot safely replace.\nUse a [${options.tablePrefix}.${serverName}] table or remove the conflicting entry first.`,
      );
    }

    if (isMcpServerCollision(owned, Object.hasOwn(blockTables, serverName))) {
      const resolution = resolveConflict(
        serverName,
        `MCP server "${serverName}" is already declared in ${options.label}.\nSkul will not replace a server it does not own: rename or remove that entry, or the one in the bundle.`,
      );

      if (resolution === "keep-existing") {
        continue;
      }

      displacedEntries.push([
        serverName,
        { format: "toml", content: blockTables[serverName] },
      ]);
    }

    blockEntries.push([serverName, renderedTable]);
    serverNames.push(serverName);
  }

  const displacedServers = Object.fromEntries(displacedEntries);

  if (Object.keys(options.rendered).length > 0 && serverNames.length === 0) {
    return {
      content: options.existingContent,
      serverNames: [],
      displacedServers,
    };
  }

  const tables = {
    ...blockTables,
    ...Object.fromEntries(blockEntries),
  };

  return {
    content: applyTomlLineEndings(
      joinTomlDocument(
        before,
        Object.keys(tables).length > 0 ? renderTomlBlock(tables) : "",
        after,
      ),
      document.format,
    ),
    serverNames,
    displacedServers,
  };
}

function subtractTomlBlock(options: {
  existingContent: string;
  tablePrefix: string;
  serverNames: string[];
  displacedServers: ReadonlyMap<string, McpDisplacedServer>;
}): McpSubtractResult {
  const document = normalizeTomlLineEndings(options.existingContent);
  let { before, blockBody, after } = splitTomlBlock(document.content);
  const tables = parseTomlBlockTables(blockBody, options.tablePrefix);

  for (const serverName of options.serverNames) {
    const displaced = options.displacedServers.get(serverName);

    if (displaced && displaced.format !== "toml") {
      throw new Error(
        `Stored displaced server "${serverName}" is not a TOML declaration`,
      );
    }

    if (Object.hasOwn(tables, serverName)) {
      delete tables[serverName];

      if (displaced) {
        tables[serverName] = displaced.content;
      }

      continue;
    }

    if (!displaced) {
      const removedBefore = removeTomlServerTable({
        content: before,
        tablePrefix: options.tablePrefix,
        serverName,
      });

      if (removedBefore !== null) {
        before = removedBefore;
        continue;
      }

      const removedAfter = removeTomlServerTable({
        content: after,
        tablePrefix: options.tablePrefix,
        serverName,
      });

      if (removedAfter !== null) {
        after = removedAfter;
      }
      continue;
    }

    const replacedBefore = replaceTomlServerTable({
      content: before,
      tablePrefix: options.tablePrefix,
      serverName,
      replacement: displaced.content,
    });

    if (replacedBefore) {
      before = replacedBefore.content;
      continue;
    }

    const replacedAfter = replaceTomlServerTable({
      content: after,
      tablePrefix: options.tablePrefix,
      serverName,
      replacement: displaced.content,
    });

    if (replacedAfter) {
      after = replacedAfter.content;
      continue;
    }

    const declarations = collectTomlServerDeclarations(
      `${before}\n${after}`,
      options.tablePrefix,
    );
    if (declarations.opaque || declarations.names.has(serverName)) {
      throw new Error(`Cannot safely restore MCP server ${serverName}`);
    }
    after = [after, displaced.content].filter(Boolean).join("\n\n");
  }

  const remainingBlock =
    Object.keys(tables).length > 0 ? renderTomlBlock(tables) : "";
  const content = applyTomlLineEndings(
    joinTomlDocument(before, remainingBlock, after),
    document.format,
  );

  return { content, emptied: content.trim() === "" };
}

interface TomlDocumentFormat {
  eol: "\n" | "\r\n";
  trailingNewlines: number;
}

function normalizeTomlLineEndings(content: string): {
  content: string;
  format: TomlDocumentFormat;
} {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.replace(/\r\n/g, "\n");
  const trailingNewlines = normalized.match(/\n*$/)?.[0].length ?? 0;

  return { content: normalized, format: { eol, trailingNewlines } };
}

function applyTomlLineEndings(
  content: string,
  format: TomlDocumentFormat,
): string {
  const body = content.replace(/\n*$/, "");
  const withLines = `${body}${"\n".repeat(format.trailingNewlines)}`;

  return format.eol === "\r\n" ? withLines.replace(/\n/g, "\r\n") : withLines;
}

function splitTomlBlock(content: string): {
  before: string;
  blockBody: string;
  after: string;
} {
  const beginIndex = content.indexOf(TOML_BLOCK_BEGIN);
  const endIndex = content.indexOf(TOML_BLOCK_END);

  if (beginIndex === -1 || endIndex === -1 || endIndex < beginIndex) {
    return { before: content.replace(/\s+$/, ""), blockBody: "", after: "" };
  }

  return {
    before: content.slice(0, beginIndex).replace(/\s+$/, ""),
    blockBody: content.slice(beginIndex + TOML_BLOCK_BEGIN.length, endIndex),
    after: content
      .slice(endIndex + TOML_BLOCK_END.length)
      .replace(/^\s+/, "")
      .replace(/\s+$/, ""),
  };
}

/** Splits a managed block into one text chunk per `[prefix.name]` table. */
function parseTomlBlockTables(
  blockBody: string,
  tablePrefix: string,
): Record<string, string> {
  const tables: Record<string, string> = Object.create(null);
  let currentName: string | undefined;
  let currentLines: string[] = [];

  const flush = () => {
    if (currentName) {
      tables[currentName] = currentLines.join("\n").replace(/\s+$/, "");
    }
  };

  for (const line of blockBody.split("\n")) {
    const header = matchTomlTableHeader(line);

    // A deeper header such as [prefix.name.env] belongs to the table above it,
    // so only a two-segment header opens a new one.
    if (header?.length === 2 && header[0] === tablePrefix) {
      flush();
      currentName = header[1];
      currentLines = [line.trim()];
      continue;
    }

    if (currentName) {
      currentLines.push(line);
    }
  }

  flush();
  return tables;
}

/** Drops a TOML comment while ignoring comment markers inside quoted strings. */
function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let index = 0; index < line.length; index++) {
    const character = line[index];

    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        quote = null;
      }
      continue;
    }

    if (quote === "'") {
      if (character === "'") {
        quote = null;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "#") {
      return line.slice(0, index);
    }
  }

  return line;
}

/**
 * Parses a TOML table header into its dotted key segments, or null when the
 * line is not one.
 *
 * TOML allows whitespace inside the brackets and around the dots, and lets each
 * segment be bare or quoted. Both the managed-block parser and the collision
 * check read headers through here so they cannot disagree about what
 * `[mcp_servers.docs]` means.
 */
function matchTomlTableHeader(line: string): string[] | null {
  const trimmed = stripTomlComment(line).trim();

  // `[[x]]` declares an array of tables, which is not a shape MCP servers use.
  if (
    !trimmed.startsWith("[") ||
    trimmed.startsWith("[[") ||
    !trimmed.endsWith("]")
  ) {
    return null;
  }

  return parseTomlKeySegments(trimmed.slice(1, -1), false);
}

interface TomlServerDeclarations {
  names: Set<string>;
  opaque: boolean;
}

function collectTomlServerDeclarations(
  content: string,
  tablePrefix: string,
): TomlServerDeclarations {
  const names = new Set<string>();
  const state: TomlScanState = { depth: 0, multilineDelimiter: null };
  let currentTable: string[] | null = null;
  let inRoot = true;
  let opaque = false;

  for (const line of content.split("\n")) {
    const atTopLevel = state.depth === 0 && state.multilineDelimiter === null;

    if (atTopLevel) {
      const trimmedLine = line.trim();

      if (trimmedLine.startsWith("[[")) {
        inRoot = false;
        currentTable = null;
        const commented = stripTomlComment(line).trim();

        if (commented.endsWith("]]")) {
          const segments = parseTomlKeySegments(commented.slice(2, -2), false);

          if (segments) {
            if (segments.length >= 2 && segments[0] === tablePrefix) {
              names.add(segments[1]);
            } else if (segments.length === 1 && segments[0] === tablePrefix) {
              opaque = true;
            }
          }
        }
        continue;
      }

      const header = readTopLevelTomlHeader(trimmedLine);

      if (header !== null) {
        inRoot = false;
        currentTable = header;

        if (header.length >= 2 && header[0] === tablePrefix) {
          names.add(header[1]);
        }
        continue;
      }

      const keySegments = parseTomlKeySegments(line, true);

      if (keySegments) {
        if (inRoot && keySegments[0] === tablePrefix) {
          if (keySegments.length === 1) {
            opaque = true;
          } else {
            names.add(keySegments[1]);
          }
        } else if (
          !inRoot &&
          currentTable?.length === 1 &&
          currentTable[0] === tablePrefix
        ) {
          names.add(keySegments[0]);
        }
      }
    }

    scanTomlLineState(line, state);
  }

  if (state.depth !== 0 || state.multilineDelimiter !== null) {
    throw new Error("Incomplete TOML value in MCP configuration");
  }
  return { names, opaque };
}

function readTopLevelTomlHeader(line: string): string[] | null {
  const header = matchTomlTableHeader(line);
  if (line.startsWith("[") && !header) {
    throw new Error("Cannot safely read TOML table header");
  }
  return header;
}

function parseTomlKeySegments(
  source: string,
  requireEquals: boolean,
): string[] | null {
  const trimmed = stripTomlComment(source).trim();

  if (trimmed === "") {
    return null;
  }

  const reader: TomlReader = { source: trimmed, index: 0 };
  const segments: string[] = [];

  for (;;) {
    skipTomlWhitespace(reader);
    const key = readTomlKey(reader);

    if (key === null) {
      return null;
    }

    segments.push(key);
    skipTomlWhitespace(reader);

    const next = reader.source[reader.index];

    if (next === ".") {
      reader.index += 1;
      continue;
    }

    if (next === undefined) {
      return requireEquals ? null : segments;
    }

    if (next === "=") {
      return requireEquals ? segments : null;
    }

    return null;
  }
}

interface TomlScanState {
  depth: number;
  multilineDelimiter: '"""' | "'''" | null;
}

function findTomlServerTableRange(
  lines: string[],
  tablePrefix: string,
  serverName: string,
): { start: number; end: number } | null {
  const state: TomlScanState = {
    depth: 0,
    multilineDelimiter: null,
  };
  let start = -1;
  let lastContentLine = -1;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const atTopLevel = state.depth === 0 && state.multilineDelimiter === null;

    if (atTopLevel) {
      const trimmedLine = line.trim();

      if (trimmedLine.startsWith("[[")) {
        if (start === -1) {
          continue;
        }

        const commented = stripTomlComment(line).trim();
        const segments = commented.endsWith("]]")
          ? parseTomlKeySegments(commented.slice(2, -2), false)
          : null;

        if (
          segments &&
          segments.length >= 3 &&
          segments[0] === tablePrefix &&
          segments[1] === serverName
        ) {
          lastContentLine = index;
          continue;
        }

        break;
      }

      const header = readTopLevelTomlHeader(trimmedLine);

      if (header !== null) {
        const belongs =
          header.length >= 2 &&
          header[0] === tablePrefix &&
          header[1] === serverName;

        if (start === -1) {
          if (
            header.length === 2 &&
            header[0] === tablePrefix &&
            header[1] === serverName
          ) {
            start = index;
            lastContentLine = index;
          }
          continue;
        }

        if (!belongs) {
          break;
        }

        lastContentLine = index;
        continue;
      }
    }

    if (start !== -1) {
      const trimmed = line.trim();

      if (
        state.depth > 0 ||
        state.multilineDelimiter !== null ||
        (trimmed !== "" && !trimmed.startsWith("#"))
      ) {
        lastContentLine = index;
      }
    }

    scanTomlLineState(line, state);
  }

  if (start === -1) {
    return null;
  }

  return { start, end: lastContentLine + 1 };
}

function hasDisconnectedTomlServerSubtable(options: {
  before: string;
  after: string;
  tablePrefix: string;
  serverName: string;
}): boolean {
  const beforeLines = options.before.split("\n");
  const afterLines = options.after.split("\n");
  const beforeRange = findTomlServerTableRange(
    beforeLines,
    options.tablePrefix,
    options.serverName,
  );
  const afterRange = beforeRange
    ? null
    : findTomlServerTableRange(
        afterLines,
        options.tablePrefix,
        options.serverName,
      );

  if (!beforeRange && !afterRange) {
    return false;
  }

  if (
    beforeRange &&
    hasTomlServerHeaderMatching(
      beforeLines,
      options,
      (index) => index < beforeRange.start || index >= beforeRange.end,
    )
  ) {
    return true;
  }

  if (
    afterRange &&
    hasTomlServerHeaderMatching(
      afterLines,
      options,
      (index) => index < afterRange.start || index >= afterRange.end,
    )
  ) {
    return true;
  }

  const otherLines = beforeRange ? afterLines : beforeLines;

  return hasTomlServerHeaderMatching(otherLines, options, () => true);
}

function hasTomlServerHeaderMatching(
  lines: string[],
  options: { tablePrefix: string; serverName: string },
  isMatchingIndex: (index: number) => boolean,
): boolean {
  const state: TomlScanState = { depth: 0, multilineDelimiter: null };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const atTopLevel = state.depth === 0 && state.multilineDelimiter === null;

    if (atTopLevel) {
      const trimmedLine = line.trim();

      if (trimmedLine.startsWith("[[")) {
        const commented = stripTomlComment(line).trim();
        const segments = commented.endsWith("]]")
          ? parseTomlKeySegments(commented.slice(2, -2), false)
          : null;

        if (
          isMatchingIndex(index) &&
          segments &&
          segments.length >= 3 &&
          segments[0] === options.tablePrefix &&
          segments[1] === options.serverName
        ) {
          return true;
        }
        continue;
      }

      const header = readTopLevelTomlHeader(trimmedLine);

      if (
        isMatchingIndex(index) &&
        header !== null &&
        header.length >= 2 &&
        header[0] === options.tablePrefix &&
        header[1] === options.serverName
      ) {
        return true;
      }

      if (header !== null) {
        continue;
      }
    }

    scanTomlLineState(line, state);
  }

  return false;
}

function scanTomlLineState(line: string, state: TomlScanState): void {
  let index = 0;

  while (index < line.length) {
    if (state.multilineDelimiter === '"""') {
      let closed = false;

      while (index < line.length) {
        if (line[index] === "\\") {
          index += 2;
          continue;
        }

        if (line.startsWith('"""', index)) {
          state.multilineDelimiter = null;
          index += 3;
          closed = true;
          break;
        }

        index += 1;
      }

      if (!closed) {
        return;
      }
      continue;
    }

    if (state.multilineDelimiter === "'''") {
      const close = line.indexOf("'''", index);

      if (close === -1) {
        return;
      }

      state.multilineDelimiter = null;
      index = close + 3;
      continue;
    }

    const character = line[index];

    if (character === "#") {
      return;
    }

    if (line.startsWith('"""', index)) {
      state.multilineDelimiter = '"""';
      index += 3;
      continue;
    }

    if (line.startsWith("'''", index)) {
      state.multilineDelimiter = "'''";
      index += 3;
      continue;
    }

    if (character === '"' || character === "'") {
      const quote = character;
      index += 1;

      while (index < line.length) {
        const current = line[index];

        if (quote === '"' && current === "\\") {
          index += 2;
          continue;
        }

        index += 1;

        if (current === quote) {
          break;
        }
      }
      continue;
    }

    if (character === "[" || character === "{") {
      state.depth += 1;
    } else if ((character === "]" || character === "}") && state.depth > 0) {
      state.depth -= 1;
    }

    index += 1;
  }
}

function replaceTomlServerTable(options: {
  content: string;
  tablePrefix: string;
  serverName: string;
  replacement: string;
}): { content: string; previous: string } | null {
  const lines = options.content.split("\n");
  const range = findTomlServerTableRange(
    lines,
    options.tablePrefix,
    options.serverName,
  );

  if (!range) {
    return null;
  }

  const previous = lines.slice(range.start, range.end).join("\n");
  const content = [
    ...lines.slice(0, range.start),
    ...options.replacement.split("\n"),
    ...lines.slice(range.end),
  ].join("\n");

  return { content, previous };
}

function removeTomlServerTable(options: {
  content: string;
  tablePrefix: string;
  serverName: string;
}): string | null {
  const lines = options.content.split("\n");
  const range = findTomlServerTableRange(
    lines,
    options.tablePrefix,
    options.serverName,
  );

  if (!range) {
    return null;
  }

  const before = lines.slice(0, range.start).join("\n").replace(/\n+$/, "");
  const after = lines.slice(range.end).join("\n").replace(/^\n+/, "");

  return [before, after].filter((section) => section !== "").join("\n\n");
}

function renderTomlTable(
  tablePrefix: string,
  serverName: string,
  fields: Record<string, unknown>,
): string {
  return [
    `[${tablePrefix}.${tomlKey(serverName)}]`,
    ...Object.entries(fields).map(
      ([key, value]) => `${tomlKey(key)} = ${tomlValue(value)}`,
    ),
  ].join("\n");
}

function renderTomlBlock(tables: Record<string, string>): string {
  return [
    TOML_BLOCK_BEGIN,
    Object.keys(tables)
      .sort()
      .map((name) => tables[name])
      .join("\n\n"),
    TOML_BLOCK_END,
  ].join("\n");
}

function joinTomlDocument(
  before: string,
  block: string,
  after: string,
): string {
  const sections = [before, block, after].filter(
    (section) => section.trim() !== "",
  );

  return sections.length === 0 ? "" : `${sections.join("\n\n")}\n`;
}

/** Quotes a TOML key unless it is already a safe bare key. */
function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/**
 * Serializes the small value space MCP servers use: strings, string arrays, and
 * string tables. TOML basic strings share JSON's escape syntax, so the standard
 * serializer produces a valid literal.
 */
function tomlValue(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => tomlValue(item)).join(", ")}]`;
  }

  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).map(
      ([key, item]) => `${tomlKey(key)} = ${tomlValue(item)}`,
    );
    return `{ ${entries.join(", ")} }`;
  }

  return JSON.stringify(value);
}

export interface McpSubtractResult {
  /**
   * The document with this bundle's servers removed, ready to be written back.
   * Empty text when the document held nothing else at all.
   */
  content: string;
  /**
   * True when nothing outside this bundle's servers remained.
   *
   * Only a file Skul created may then be deleted. A file that was already there
   * is written back as `content` instead, because deleting a document Skul does
   * not own would discard the user's file along with Skul's servers.
   */
  emptied: boolean;
}

/** Removes owned servers and restores displaced entries. The caller decides whether to delete an empty file. */
export function subtractMcpConfigServers(options: {
  toolName: ToolName;
  existingContent: string;
  serverNames: string[];
  displacedServers?: McpDisplacedServers;
  configPath?: string;
}): McpSubtractResult {
  const dialect = requireDialect(options.toolName);
  const label = describeConfig(options.toolName, options.configPath);

  const displacedServers = new Map(
    Object.entries(options.displacedServers ?? {}),
  );
  if (dialect.format === "toml") {
    return subtractTomlBlock({
      existingContent: options.existingContent,
      tablePrefix: dialect.serversKey,
      serverNames: options.serverNames,
      displacedServers,
    });
  }

  const document = parseExistingDocument(options.existingContent, label);
  const container = readJsonServerContainer(document, dialect, label);
  const existingServers = readServersObject(container, dialect, label);
  const remainingServers = new Map(Object.entries(existingServers));
  for (const name of options.serverNames) {
    const displaced = displacedServers.get(name);
    if (!displaced) {
      remainingServers.delete(name);
      continue;
    }
    if (displaced.format !== "json") {
      throw new Error(
        `Stored displaced server "${name}" is not a JSON declaration`,
      );
    }
    remainingServers.set(name, displaced.value);
  }

  if (remainingServers.size > 0) {
    return {
      content: formatDocument(
        setJsonServerContainer(document, dialect, {
          ...container,
          [dialect.serversKey]: Object.fromEntries(remainingServers),
        }),
      ),
      emptied: false,
    };
  }

  const { [dialect.serversKey]: _servers, ...otherSettings } = container;
  const remainingDocument =
    dialect.jsonParentKey && Object.keys(otherSettings).length === 0
      ? Object.fromEntries(
          Object.entries(document).filter(
            ([key]) => key !== dialect.jsonParentKey,
          ),
        )
      : setJsonServerContainer(document, dialect, otherSettings);

  return {
    content: formatDocument(remainingDocument),
    emptied: holdsOnlySchema(remainingDocument),
  };
}

/**
 * Reads back the servers Skul owns in a document as they stand on disk.
 *
 * Returns null when any of them is no longer declared or the managed block
 * cannot be read. The returned text is the stored overlay when the declarations
 * still match it by value, so harmless formatting changes do not make the
 * shadow look stale.
 */
export function extractMcpOverlay(options: {
  toolName: ToolName;
  content: string;
  overlay: RenderedMcpServers;
}): string | null {
  const dialect = requireDialect(options.toolName);
  const serverNames = Object.keys(options.overlay);

  if (dialect.format === "toml") {
    const { before, blockBody, after } = splitTomlBlock(options.content);
    const tables = parseTomlBlockValues(blockBody, dialect.serversKey);

    if (tables === null) {
      return null;
    }

    const declaredEntries: Array<[string, Record<string, unknown>]> = [];

    for (const serverName of serverNames) {
      const fields =
        tables[serverName] ??
        readTomlServerFields(before, dialect.serversKey, serverName) ??
        readTomlServerFields(after, dialect.serversKey, serverName);

      if (!fields) {
        return null;
      }

      declaredEntries.push([serverName, fields]);
    }

    const declared = Object.fromEntries(declaredEntries);

    return isDeepStrictEqual(declared, options.overlay)
      ? JSON.stringify(options.overlay)
      : JSON.stringify(declared);
  }

  let servers: Record<string, unknown>;

  try {
    const label = describeConfig(options.toolName);
    servers = readServersObject(
      readJsonServerContainer(
        parseExistingDocument(options.content, label),
        dialect,
        label,
      ),
      dialect,
      label,
    );
  } catch {
    return null;
  }

  if (!serverNames.every((serverName) => Object.hasOwn(servers, serverName))) {
    return null;
  }

  return JSON.stringify(
    Object.fromEntries(
      serverNames.map((serverName) => [serverName, servers[serverName]]),
    ),
  );
}

function readTomlServerFields(
  content: string,
  tablePrefix: string,
  serverName: string,
): Record<string, unknown> | null {
  const lines = content.split("\n");
  const range = findTomlServerTableRange(lines, tablePrefix, serverName);

  if (!range) {
    return null;
  }

  return parseTomlTableValues(
    lines.slice(range.start, range.end).join("\n"),
    tablePrefix,
    serverName,
  );
}

function parseTomlBlockValues(
  blockBody: string,
  tablePrefix: string,
): Record<string, Record<string, unknown>> | null {
  const tables = parseTomlBlockTables(blockBody, tablePrefix);
  const parsed: Record<string, Record<string, unknown>> = Object.create(null);

  for (const [serverName, table] of Object.entries(tables)) {
    const fields = parseTomlTableValues(table, tablePrefix, serverName);

    if (fields === null) {
      return null;
    }

    parsed[serverName] = fields;
  }

  return parsed;
}

function parseTomlTableValues(
  table: string,
  tablePrefix: string,
  serverName: string,
): Record<string, unknown> | null {
  const lines = table.split("\n");
  const header = matchTomlTableHeader(lines.shift()?.trim() ?? "");

  if (
    header === null ||
    header.length !== 2 ||
    header[0] !== tablePrefix ||
    header[1] !== serverName
  ) {
    return null;
  }

  const reader: TomlReader = {
    source: lines.join("\n"),
    index: 0,
  };
  const fields: Record<string, unknown> = {};

  for (;;) {
    skipTomlTrivia(reader);

    if (reader.index === reader.source.length) {
      return fields;
    }

    const key = readTomlKey(reader);

    if (key === null) {
      return null;
    }

    skipTomlWhitespace(reader);

    if (reader.source[reader.index] !== "=") {
      return null;
    }

    reader.index += 1;
    skipTomlWhitespace(reader);

    const value = readTomlValue(reader);

    if (value === null || Object.hasOwn(fields, key)) {
      return null;
    }

    fields[key] = value;
  }
}

interface TomlReader {
  source: string;
  index: number;
}

function readTomlKey(reader: TomlReader): string | null {
  const rest = reader.source.slice(reader.index);

  if (rest.startsWith('"')) {
    const value = readTomlString(reader, '"');
    return value;
  }

  if (rest.startsWith("'")) {
    return readTomlString(reader, "'");
  }

  const bare = rest.match(/^[A-Za-z0-9_-]+/);

  if (!bare) {
    return null;
  }

  reader.index += bare[0].length;
  return bare[0];
}

function readTomlValue(reader: TomlReader): unknown | null {
  const character = reader.source[reader.index];

  if (character === '"') {
    return readTomlString(reader, '"');
  }

  if (character === "'") {
    return readTomlString(reader, "'");
  }

  if (character === "[") {
    return readTomlStringArray(reader);
  }

  if (character === "{") {
    return readTomlStringTable(reader);
  }

  return null;
}

function readTomlString(reader: TomlReader, quote: '"' | "'"): string | null {
  reader.index += 1;
  const start = reader.index;

  if (quote === "'") {
    const end = reader.source.indexOf("'", reader.index);

    if (end === -1) {
      return null;
    }

    reader.index = end + 1;
    return reader.source.slice(start, end);
  }

  let escaped = false;

  while (reader.index < reader.source.length) {
    const character = reader.source[reader.index];

    if (character === '"' && !escaped) {
      const encoded = reader.source.slice(start - 1, reader.index + 1);
      reader.index += 1;

      try {
        const normalized = encoded.replace(
          /\\\\|\\U([0-9a-fA-F]{8})/g,
          (match, hex) =>
            hex
              ? JSON.stringify(
                  String.fromCodePoint(Number.parseInt(hex, 16)),
                ).slice(1, -1)
              : match,
        );
        return JSON.parse(normalized) as string;
      } catch {
        return null;
      }
    }

    if (character === "\\") {
      escaped = !escaped;
    } else {
      escaped = false;
    }

    reader.index += 1;
  }

  return null;
}

function readTomlStringArray(reader: TomlReader): string[] | null {
  reader.index += 1;
  const values: string[] = [];

  for (;;) {
    skipTomlWhitespace(reader);

    if (reader.source[reader.index] === "]") {
      reader.index += 1;
      return values;
    }

    const value = readTomlValue(reader);

    if (typeof value !== "string") {
      return null;
    }

    values.push(value);
    skipTomlWhitespace(reader);

    if (reader.source[reader.index] === "]") {
      reader.index += 1;
      return values;
    }

    if (reader.source[reader.index] !== ",") {
      return null;
    }

    reader.index += 1;
  }
}

function readTomlStringTable(
  reader: TomlReader,
): Record<string, string> | null {
  reader.index += 1;
  const values: Record<string, string> = {};

  for (;;) {
    skipTomlWhitespace(reader);

    if (reader.source[reader.index] === "}") {
      reader.index += 1;
      return values;
    }

    const key = readTomlKey(reader);

    if (key === null) {
      return null;
    }

    skipTomlWhitespace(reader);

    if (reader.source[reader.index] !== "=") {
      return null;
    }

    reader.index += 1;
    skipTomlWhitespace(reader);

    const value = readTomlValue(reader);

    if (typeof value !== "string" || Object.hasOwn(values, key)) {
      return null;
    }

    values[key] = value;
    skipTomlWhitespace(reader);

    if (reader.source[reader.index] === "}") {
      reader.index += 1;
      return values;
    }

    if (reader.source[reader.index] !== ",") {
      return null;
    }

    reader.index += 1;
  }
}

function skipTomlWhitespace(reader: TomlReader): void {
  while (/\s/.test(reader.source[reader.index] ?? "")) {
    reader.index += 1;
  }
}

function skipTomlTrivia(reader: TomlReader): void {
  for (;;) {
    skipTomlWhitespace(reader);

    if (reader.source[reader.index] !== "#") {
      return;
    }

    const newline = reader.source.indexOf("\n", reader.index);
    reader.index = newline === -1 ? reader.source.length : newline + 1;
  }
}

function requireDialect(toolName: ToolName): McpConfigDialect {
  const dialect = MCP_CONFIG_DIALECTS[toolName];

  if (!dialect) {
    throw new Error(`Tool does not support MCP servers: ${toolName}`);
  }

  return dialect;
}

function parseExistingDocument(
  content: string | undefined,
  label: string,
): Record<string, unknown> {
  if (content === undefined || content.trim() === "") {
    return {};
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(
      `Existing MCP configuration ${label} is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Existing MCP configuration ${label} must be a JSON object`,
    );
  }

  return parsed as Record<string, unknown>;
}

/** Reads the parent of a JSON server map without replacing unrelated settings. */
function readJsonServerContainer(
  document: Record<string, unknown>,
  dialect: McpConfigDialect,
  label: string,
): Record<string, unknown> {
  if (!dialect.jsonParentKey) return document;

  const container = document[dialect.jsonParentKey];
  if (container === undefined || container === null) return {};
  if (typeof container !== "object" || Array.isArray(container)) {
    throw new Error(
      `"${dialect.jsonParentKey}" in ${label} must be an object.\nSkul will not overwrite it, because that would discard configuration it does not own.`,
    );
  }
  return container as Record<string, unknown>;
}

function setJsonServerContainer(
  document: Record<string, unknown>,
  dialect: McpConfigDialect,
  container: Record<string, unknown>,
): Record<string, unknown> {
  return dialect.jsonParentKey
    ? { ...document, [dialect.jsonParentKey]: container }
    : container;
}

/** Rejects a malformed server map so merging cannot discard user settings. */
function readServersObject(
  document: Record<string, unknown>,
  dialect: McpConfigDialect,
  label: string,
): Record<string, unknown> {
  const servers = document[dialect.serversKey];

  if (servers === undefined || servers === null) {
    return {};
  }

  if (typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error(
      `"${dialect.serversKey}" in ${label} must be an object.\nSkul will not overwrite it, because that would discard configuration it does not own.`,
    );
  }

  return servers as Record<string, unknown>;
}

/** True when only a `$schema` pointer remains, which is not worth keeping a file for. */
function holdsOnlySchema(document: Record<string, unknown>): boolean {
  return Object.keys(document).every((key) => key === "$schema");
}

function formatDocument(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

/**
 * Substitutes the two placeholders the specification defines.
 *
 * Replacement is literal and single-pass: an expanded value that itself looks
 * like a placeholder is left alone, as the spec requires non-recursive
 * expansion.
 */
function expandPlaceholders(
  value: string,
  pluginPaths: McpPluginPaths,
): string {
  const expanded = value
    .split(PLUGIN_ROOT_PLACEHOLDER)
    .join(pluginPaths.pluginRoot);

  if (!expanded.includes(PLUGIN_DATA_PLACEHOLDER)) {
    return expanded;
  }

  if (!pluginPaths.pluginData) {
    throw new Error(
      "${PLUGIN_DATA} is not available when materializing this bundle",
    );
  }

  return expanded.split(PLUGIN_DATA_PLACEHOLDER).join(pluginPaths.pluginData);
}

function expandPlaceholderValues(
  values: Record<string, string>,
  pluginPaths: McpPluginPaths,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      expandPlaceholders(value, pluginPaths),
    ]),
  );
}

function parseMcpServer(input: unknown, label: string): McpServer {
  const server = expectRecord(input, label);
  const transport = expectTransport(server.type, `${label}.type`);

  if (transport === "stdio") {
    return {
      transport,
      command: expectNonEmptyString(server.command, `${label}.command`),
      ...(server.args !== undefined
        ? { args: expectStringArray(server.args, `${label}.args`) }
        : {}),
      ...(server.env !== undefined
        ? { env: expectStringRecord(server.env, `${label}.env`) }
        : {}),
      ...(server.cwd !== undefined
        ? { cwd: expectNonEmptyString(server.cwd, `${label}.cwd`) }
        : {}),
    };
  }

  return {
    transport,
    url: expectNonEmptyString(server.url, `${label}.url`),
    ...(server.headers !== undefined
      ? { headers: expectStringRecord(server.headers, `${label}.headers`) }
      : {}),
  };
}

function expectTransport(
  input: unknown,
  label: string,
): McpServer["transport"] {
  if (input === "stdio" || input === "streamable-http" || input === "sse") {
    return input;
  }

  throw new Error(`${label} must be one of: stdio, streamable-http, sse`);
}

function expectServerName(name: string): string {
  if (name.trim() === "") {
    throw new Error("mcpServers keys must be non-empty server names");
  }

  return name;
}

function expectRecord(input: unknown, label: string): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`${label} must be an object`);
  }

  return input as Record<string, unknown>;
}

function expectNonEmptyString(input: unknown, label: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new Error(`${label} is required`);
  }

  return input;
}

function expectStringArray(input: unknown, label: string): string[] {
  if (!Array.isArray(input) || input.some((it) => typeof it !== "string")) {
    throw new Error(`${label} must be an array of strings`);
  }

  return input as string[];
}

function expectStringRecord(
  input: unknown,
  label: string,
): Record<string, string> {
  const record = expectRecord(input, label);

  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== "string") {
      throw new Error(`${label}.${key} must be a string`);
    }
  }

  return record as Record<string, string>;
}
