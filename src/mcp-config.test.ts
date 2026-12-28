import { describe, expect, it, vi } from "vitest";

import {
  extractMcpOverlay,
  globalMcpCapableToolNames,
  type McpPluginPaths,
  type McpServer,
  type McpServerConflictAction,
  mergeRenderedMcpServers,
  parseMcpConfig,
  renderMcpServers,
  resolveMcpServerConflicts,
  subtractMcpConfigServers,
  supportsMcpConfig,
} from "./mcp-config";
import {
  listGlobalToolDefinitions,
  listToolDefinitions,
  type ToolName,
} from "./tool-mapping";

const PLUGIN_PATHS = {
  pluginRoot: "/library/github.com/acme/bundles/react",
  pluginData: "/data/github.com/acme/bundles/react",
};

function mergeMcpConfigDocument(options: {
  toolName: ToolName;
  servers: Record<string, McpServer>;
  pluginPaths: McpPluginPaths;
  existingContent?: string;
  ownedServerNames?: string[];
  conflictResolutions?: Record<string, McpServerConflictAction>;
  configPath?: string;
}) {
  return mergeRenderedMcpServers({
    toolName: options.toolName,
    renderedServers: renderMcpServers(options),
    existingContent: options.existingContent,
    ownedServerNames: options.ownedServerNames,
    conflictResolutions: options.conflictResolutions,
    configPath: options.configPath,
  });
}

describe("parseMcpConfig", () => {
  it("reads a stdio server with its arguments, environment, and working directory", () => {
    // Given an Agent Plugins mcp.json declaring one stdio server
    const document = {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        docs: {
          type: "stdio",
          command: "./bin/server",
          args: ["--port", "8080"],
          env: { TOKEN: "abc" },
          cwd: "./work",
        },
      },
    };

    // When it is parsed
    const servers = parseMcpConfig(document);

    // Then every declared field is preserved
    expect(servers).toEqual({
      docs: {
        transport: "stdio",
        command: "./bin/server",
        args: ["--port", "8080"],
        env: { TOKEN: "abc" },
        cwd: "./work",
      },
    });
  });

  it("reads a streamable-http server with its headers", () => {
    // Given a remote server declaration
    const document = {
      mcpServers: {
        remote: {
          type: "streamable-http",
          url: "https://example.com/mcp",
          headers: { "X-Custom": "value" },
        },
      },
    };

    // When it is parsed
    const servers = parseMcpConfig(document);

    // Then the transport and remote fields are preserved
    expect(servers).toEqual({
      remote: {
        transport: "streamable-http",
        url: "https://example.com/mcp",
        headers: { "X-Custom": "value" },
      },
    });
  });

  it("rejects a server declaring an unknown transport", () => {
    // Given a server with a transport outside the specification
    const document = {
      mcpServers: { bad: { type: "websocket", url: "ws://x" } },
    };

    // When it is parsed / Then the invalid transport is reported by name
    expect(() => parseMcpConfig(document)).toThrow(
      "mcpServers.bad.type must be one of: stdio, streamable-http, sse",
    );
  });

  it("rejects a stdio server missing its command", () => {
    // Given a stdio server without a command
    const document = { mcpServers: { bad: { type: "stdio", args: ["x"] } } };

    // When it is parsed / Then the missing field is reported
    expect(() => parseMcpConfig(document)).toThrow(
      "mcpServers.bad.command is required",
    );
  });

  it("rejects a document without an mcpServers object", () => {
    // Given a document missing the required top-level key
    const document = {
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
    };

    // When it is parsed / Then the missing key is reported
    expect(() => parseMcpConfig(document)).toThrow(
      "mcpServers must be an object",
    );
  });

  it("rejects non-string environment values rather than coercing them", () => {
    // Given an env entry holding a number
    const document = {
      mcpServers: { bad: { type: "stdio", command: "x", env: { PORT: 8080 } } },
    };

    // When it is parsed / Then the offending key is named
    expect(() => parseMcpConfig(document)).toThrow(
      "mcpServers.bad.env.PORT must be a string",
    );
  });
});

describe("mergeMcpConfigDocument", () => {
  it("writes Claude Code servers under mcpServers with an explicit stdio type", () => {
    // Given one stdio server
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "server" } },
    });

    // When it is rendered for Claude Code
    const document = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then the tool's own key and discriminator are used
    expect(JSON.parse(document)).toEqual({
      mcpServers: { docs: { type: "stdio", command: "server" } },
    });
  });

  it("translates streamable-http to the http type Claude Code understands", () => {
    // Given a streamable-http server
    const servers = parseMcpConfig({
      mcpServers: { remote: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When it is rendered for Claude Code
    const document = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then the specification's transport name is mapped to the tool's spelling
    expect(JSON.parse(document)).toEqual({
      mcpServers: { remote: { type: "http", url: "https://x/mcp" } },
    });
  });

  it("writes Copilot servers in the Agent Host's vocabulary", () => {
    // Given one stdio server
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "server" } },
    });

    // When it is rendered for Copilot
    const document = mergeMcpConfigDocument({
      toolName: "copilot",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then a stdio server is `local` and carries the tool allowlist the Agent
    // Host expects — not the `servers` key VS Code chat keeps for itself
    expect(JSON.parse(document)).toEqual({
      mcpServers: {
        docs: { type: "local", command: "server", tools: ["*"] },
      },
    });
  });

  it("omits the type discriminator for a Cursor remote server", () => {
    // Given a remote server rendered for Cursor, which infers transport from url
    const servers = parseMcpConfig({
      mcpServers: { remote: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When it is rendered
    const document = mergeMcpConfigDocument({
      toolName: "cursor",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then no type field is emitted
    expect(JSON.parse(document)).toEqual({
      mcpServers: { remote: { url: "https://x/mcp" } },
    });
  });

  it("omits the type discriminator for Kiro, which does not document one", () => {
    // Given a stdio server rendered for Kiro
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "server", args: ["--x"] } },
    });

    // When it is rendered
    const document = mergeMcpConfigDocument({
      toolName: "kiro",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then only the fields Kiro documents are written
    expect(JSON.parse(document)).toEqual({
      mcpServers: { docs: { command: "server", args: ["--x"] } },
    });
  });

  it("expands plugin placeholders in arguments, environment values, and cwd", () => {
    // Given a server referencing both specification placeholders
    const servers = parseMcpConfig({
      mcpServers: {
        docs: {
          type: "stdio",
          command: "server",
          args: ["--root", "${PLUGIN_ROOT}/data"],
          env: { CACHE: "${PLUGIN_DATA}/cache" },
          cwd: "${PLUGIN_ROOT}",
        },
      },
    });

    // When it is rendered
    const document = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then each placeholder is replaced with the absolute path Skul assigns
    expect(JSON.parse(document).mcpServers.docs).toEqual({
      type: "stdio",
      command: "server",
      args: ["--root", `${PLUGIN_PATHS.pluginRoot}/data`],
      env: { CACHE: `${PLUGIN_PATHS.pluginData}/cache` },
      cwd: PLUGIN_PATHS.pluginRoot,
    });
  });

  it("leaves the command untouched so it stays a single executable token", () => {
    // Given a command that itself looks like a placeholder reference
    const servers = parseMcpConfig({
      mcpServers: {
        docs: { type: "stdio", command: "${PLUGIN_ROOT}/bin/server" },
      },
    });

    // When it is rendered
    const document = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then the command is emitted verbatim, as the specification requires
    expect(JSON.parse(document).mcpServers.docs.command).toBe(
      "${PLUGIN_ROOT}/bin/server",
    );
  });

  it("fails loudly when a bundle uses ${PLUGIN_DATA} but no data directory is available", () => {
    // Given a server referencing the data placeholder
    const servers = parseMcpConfig({
      mcpServers: {
        docs: { type: "stdio", command: "server", args: ["${PLUGIN_DATA}"] },
      },
    });

    // When it is rendered without a data directory / Then rendering is refused
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "claude-code",
        servers,
        pluginPaths: { pluginRoot: PLUGIN_PATHS.pluginRoot },
      }),
    ).toThrow("${PLUGIN_DATA} is not available");
  });

  it("refuses to render for a tool with no known MCP configuration", () => {
    // Given a name that is not one of the supported tools. Every supported tool
    // now has a dialect, so only a name the type system would have rejected can
    // reach this guard; the cast stands in for a caller that skipped that check.
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "server" } },
    });

    // When it is rendered for that tool / Then the tool is named in the error
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "gemini-cli" as ToolName,
        servers,
        pluginPaths: PLUGIN_PATHS,
      }),
    ).toThrow("Tool does not support MCP servers: gemini-cli");
  });
});

describe("dialect matrix", () => {
  const stdio = parseMcpConfig({
    mcpServers: {
      srv: {
        type: "stdio",
        command: "run",
        args: ["--root", "${PLUGIN_ROOT}/ref"],
        env: { TOKEN: "t" },
        cwd: "${PLUGIN_ROOT}",
      },
    },
  });
  const sse = parseMcpConfig({
    mcpServers: {
      srv: { type: "sse", url: "https://x/sse", headers: { "X-Key": "v" } },
    },
  });

  it.each([
    [
      "claude-code",
      "mcpServers",
      {
        type: "stdio",
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { type: "sse", url: "https://x/sse", headers: { "X-Key": "v" } },
    ],
    [
      "cursor",
      "mcpServers",
      {
        type: "stdio",
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { url: "https://x/sse", headers: { "X-Key": "v" } },
    ],
    [
      "copilot",
      "mcpServers",
      {
        type: "local",
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
        tools: ["*"],
      },
      {
        type: "sse",
        url: "https://x/sse",
        headers: { "X-Key": "v" },
        tools: ["*"],
      },
    ],
    [
      "kiro",
      "mcpServers",
      {
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { url: "https://x/sse", headers: { "X-Key": "v" } },
    ],
    [
      "opencode",
      "mcp",
      {
        type: "local",
        enabled: true,
        command: ["run", "--root", "/lib/ref"],
        environment: { TOKEN: "t" },
        cwd: "/lib",
      },
      {
        type: "remote",
        url: "https://x/sse",
        enabled: true,
        headers: { "X-Key": "v" },
      },
    ],
    [
      "antigravity",
      "mcpServers",
      {
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { serverUrl: "https://x/sse", headers: { "X-Key": "v" } },
    ],
    [
      "kimi",
      "mcpServers",
      {
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { transport: "sse", url: "https://x/sse", headers: { "X-Key": "v" } },
    ],
    [
      "cline",
      "mcpServers",
      {
        command: "run",
        args: ["--root", "/lib/ref"],
        env: { TOKEN: "t" },
        cwd: "/lib",
      },
      { type: "sse", url: "https://x/sse", headers: { "X-Key": "v" } },
    ],
  ] as const)("renders stdio and sse servers in %s's vocabulary", (toolName, serversKey, expectedStdio, expectedRemote) => {
    // Given a stdio server and an sse server
    const paths = { pluginRoot: "/lib", pluginData: "/data" };

    // When each is rendered for the tool
    const stdioDocument = JSON.parse(
      mergeMcpConfigDocument({ toolName, servers: stdio, pluginPaths: paths })
        .content,
    );
    const sseDocument = JSON.parse(
      mergeMcpConfigDocument({ toolName, servers: sse, pluginPaths: paths })
        .content,
    );

    // Then every field is spelled the way that tool documents
    expect(stdioDocument[serversKey].srv).toEqual(expectedStdio);
    expect(sseDocument[serversKey].srv).toEqual(expectedRemote);
  });

  it("renders a stdio server for Codex as a bare table with no type field", () => {
    // Given a stdio server rendered for Codex
    const content = mergeMcpConfigDocument({
      toolName: "codex",
      servers: stdio,
      pluginPaths: { pluginRoot: "/lib", pluginData: "/data" },
    }).content;

    // Then every field lands in Codex's own spelling, and none is invented
    expect(content).toContain("[mcp_servers.srv]");
    expect(content).toContain('command = "run"');
    expect(content).toContain('args = ["--root", "/lib/ref"]');
    expect(content).toContain('env = { TOKEN = "t" }');
    expect(content).toContain('cwd = "/lib"');
    expect(content).not.toContain("type =");
  });

  it("renders an sse server for Codex as a url table with http_headers", () => {
    // Given an sse server rendered for Codex
    const content = mergeMcpConfigDocument({
      toolName: "codex",
      servers: sse,
      pluginPaths: { pluginRoot: "/lib", pluginData: "/data" },
    }).content;

    // Then Codex's own header key is used
    expect(content).toContain('url = "https://x/sse"');
    expect(content).toContain('http_headers = { X-Key = "v" }');
  });

  it("uses Qwen Code's HTTP endpoint key for streamable HTTP servers", () => {
    // Given a streamable HTTP server in a bundle
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When the server is rendered for the target tool
    const content = mergeMcpConfigDocument({
      toolName: "qwen",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then the tool treats it as streamable HTTP rather than SSE
    expect(JSON.parse(content).mcpServers.docs).toEqual({
      httpUrl: "https://x/mcp",
    });
  });

  it("uses Kimi Code CLI's default HTTP transport for remote servers", () => {
    // Given a streamable HTTP server in a bundle
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When the server is rendered for Kimi Code CLI
    const content = mergeMcpConfigDocument({
      toolName: "kimi",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then Kimi infers HTTP from the URL without a transport field
    expect(JSON.parse(content).mcpServers.docs).toEqual({
      url: "https://x/mcp",
    });
  });

  it("merges and removes ZCode servers without changing other settings", () => {
    // Given an existing ZCode configuration with its own server and settings
    const existingContent = JSON.stringify({
      mcp: {
        enabled: true,
        servers: { mine: { type: "stdio", command: "mine" } },
      },
      features: { mcp: true },
    });
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When Skul installs and then removes its server
    const merged = mergeMcpConfigDocument({
      toolName: "zcode",
      existingContent,
      servers,
      pluginPaths: PLUGIN_PATHS,
    });
    const restored = subtractMcpConfigServers({
      toolName: "zcode",
      existingContent: merged.content,
      serverNames: merged.serverNames,
    });

    // Then ZCode receives its HTTP dialect and the user's settings survive removal
    expect(JSON.parse(merged.content)).toEqual({
      mcp: {
        enabled: true,
        servers: {
          mine: { type: "stdio", command: "mine" },
          docs: { type: "http", url: "https://x/mcp" },
        },
      },
      features: { mcp: true },
    });
    expect(JSON.parse(restored.content)).toEqual(JSON.parse(existingContent));
  });

  it("marks Cline's streamable HTTP transport explicitly", () => {
    // Given a portable remote MCP server
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "streamable-http", url: "https://x/mcp" } },
    });

    // When it is rendered for Cline
    const content = mergeMcpConfigDocument({
      toolName: "cline",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then Cline uses HTTP instead of its legacy SSE default
    expect(JSON.parse(content).mcpServers.docs).toEqual({
      type: "streamableHttp",
      url: "https://x/mcp",
    });
  });

  it("merges Grok servers into TOML while retaining user settings", () => {
    // Given an existing Grok config and an MCP server from a bundle
    const existingContent = '[models]\ndefault = "grok-build"\n';
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });

    // When Skul adds the server
    const content = mergeMcpConfigDocument({
      toolName: "grok",
      existingContent,
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then the Grok settings and server are both present
    expect(content).toContain(existingContent);
    expect(content).toContain("[mcp_servers.docs]");
    expect(content).toContain('command = "docs-server"');
  });
});

describe("server name collisions", () => {
  const docs = parseMcpConfig({
    mcpServers: { docs: { type: "stdio", command: "docs" } },
  });

  it.each([
    ["claude-code", "mcpServers"],
    ["cursor", "mcpServers"],
    ["copilot", "mcpServers"],
    ["kiro", "mcpServers"],
    ["opencode", "mcp"],
  ] as const)("refuses to replace a server %s's configuration already declares", (toolName, serversKey) => {
    // Given a configuration that already declares the same server name
    const existingContent = JSON.stringify({
      [serversKey]: { docs: { command: "user-own" } },
    });

    // When a bundle would add it again / Then the collision is refused
    expect(() =>
      mergeMcpConfigDocument({
        toolName,
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
      }),
    ).toThrow('MCP server "docs" is already declared');
  });

  it("still overwrites a server this bundle already owns", () => {
    // Given a server the bundle previously wrote
    const existingContent = JSON.stringify({
      mcpServers: { docs: { type: "stdio", command: "stale" } },
    });

    // When the same bundle re-applies with itself named as owner
    const document = JSON.parse(
      mergeMcpConfigDocument({
        toolName: "claude-code",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
        ownedServerNames: ["docs"],
      }).content,
    );

    // Then its own entry is refreshed rather than refused
    expect(document.mcpServers.docs.command).toBe("docs");
  });

  it("skips a colliding JSON server when the existing entry is kept", () => {
    // Given a configuration declaring "docs" and a bundle declaring it too
    const existingContent = JSON.stringify({
      mcpServers: { docs: { command: "user-own" } },
    });
    const servers = parseMcpConfig({
      mcpServers: {
        docs: { type: "stdio", command: "bundle-docs" },
        remote: { type: "streamable-http", url: "https://x/mcp" },
      },
    });

    // When the collision is resolved by keeping the existing server
    const merged = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "keep-existing" },
    });

    // Then only the non-colliding server is owned and written
    expect(merged.serverNames).toEqual(["remote"]);
    expect(merged.displacedServers).toEqual({});
    expect(JSON.parse(merged.content).mcpServers.docs).toEqual({
      command: "user-own",
    });
    expect(JSON.parse(merged.content).mcpServers.remote).toBeDefined();
  });

  it("records and restores a displaced JSON server", () => {
    // Given a configuration declaring "docs" with the user's own values
    const existingContent = `${JSON.stringify(
      { mcpServers: { docs: { command: "user-own" } } },
      null,
      2,
    )}\n`;

    // When the bundle takes over the server and is later removed
    const merged = mergeMcpConfigDocument({
      toolName: "claude-code",
      servers: { ...docs, constructor: docs.docs },
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "use-bundle" },
    });
    expect(merged.displacedServers).toEqual({
      docs: { format: "json", value: { command: "user-own" } },
    });
    const restored = subtractMcpConfigServers({
      toolName: "claude-code",
      existingContent: merged.content,
      serverNames: merged.serverNames,
      displacedServers: merged.displacedServers,
    });

    // Then the user's original server is back
    expect(restored.content).toBe(existingContent);
  });

  it("skips a colliding TOML server when the existing entry is kept", () => {
    // Given a Codex config declaring "docs" outside Skul's managed block
    const existingContent =
      '[mcp_servers.docs] # user docs\ncommand = "user-own"\n';

    // When the collision is resolved by keeping the existing server
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "keep-existing" },
    });

    // Then the config and ownership exclude the skipped server
    expect(merged.content).toBe(existingContent);
    expect(merged.serverNames).toEqual([]);
  });

  it.each([
    'instructions = """unfinished',
    "args = [",
  ])("refuses to restore a missing Codex server inside an unfinished value (%s)", (existingContent) => {
    expect(() =>
      subtractMcpConfigServers({
        toolName: "codex",
        existingContent,
        serverNames: ["docs"],
        displacedServers: {
          docs: {
            format: "toml",
            content: '[mcp_servers.docs]\ncommand = "old"',
          },
        },
      }),
    ).toThrow(/Incomplete TOML/);
  });

  it("restores a missing Codex server without dropping another bundle’s __proto__ server", () => {
    // Given the repaired configuration lacks the displaced server
    const original = '[mcp_servers.docs]\ncommand = "original"';

    const existingContent =
      '# >>> SKUL:MCP BEGIN — managed by skul, do not edit\n[mcp_servers.__proto__]\ncommand = "other"\n# <<< SKUL:MCP END\n';

    // When cleanup retries
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent,
      serverNames: ["docs"],
      displacedServers: { docs: { format: "toml", content: original } },
    });

    // Then the restored server and the other bundle’s overlay both survive
    expect(restored.content).toBe(`${existingContent}\n${original}\n`);
    const overlay = { ["__proto__"]: { command: "other" } };
    expect(
      extractMcpOverlay({
        toolName: "codex",
        content: restored.content,
        overlay,
      }),
    ).toBe(JSON.stringify(overlay));
  });

  it("records and restores a displaced TOML server in place", () => {
    // Given a Codex config declaring "docs" with a multiline array before other sections
    const existingContent =
      '# keep me\n\n[mcp_servers.docs] # user docs\ncommand = "user-own"\nargs = [\n  ["nested"]\n]\n\n[profiles."\\U00000061"]\nmodel = "keep"\n\n[[some_array]]\nname = "keep"\n\n# other server\n[mcp_servers.other]\ncommand = "other"\n';

    // When the bundle takes over the server and is later removed
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: { ...docs, constructor: docs.docs },
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "use-bundle" },
    });
    expect(merged.content).not.toContain('command = "user-own"');
    expect(merged.content).toContain(
      '# other server\n[mcp_servers.other]\ncommand = "other"',
    );
    expect(merged.content).toContain(
      '[profiles."\\U00000061"]\nmodel = "keep"',
    );
    expect(merged.displacedServers).toHaveProperty("docs.format", "toml");
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: merged.content,
      serverNames: merged.serverNames,
      displacedServers: merged.displacedServers,
    });

    // Then the user's original declaration and layout are restored
    expect(restored.content).toBe(existingContent);
  });

  it("replaces and restores a server table with a contiguous array subtable", () => {
    // Given docs followed by an array-of-tables subtable of the same server
    const existingContent =
      '[mcp_servers.docs]\ncommand = "user"\n\n[[mcp_servers.docs.items]]\nname = "x"\n';

    // When the bundle takes over docs and is later removed
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "use-bundle" },
    });
    expect(merged.content).not.toContain("[[mcp_servers.docs.items]]");
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: merged.content,
      serverNames: merged.serverNames,
      displacedServers: merged.displacedServers,
    });

    // Then the original table and array subtable return exactly
    expect(restored.content).toBe(existingContent);
  });

  it("refuses to replace a TOML server with a preceding array subtable", () => {
    // Given docs declared after an array-of-tables subtable of the same server
    const existingContent =
      '[[mcp_servers.docs.tools]]\nname = "x"\n\n[mcp_servers.docs]\ncommand = "user"\n';

    // When the bundle chooses its own server / Then Skul fails closed
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
        conflictResolutions: { docs: "use-bundle" },
      }),
    ).toThrow(/subtables separated/);

    // And keeping existing leaves the config unchanged
    const kept = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "keep-existing" },
    });
    expect(kept.content).toBe(existingContent);
  });

  it("refuses to replace a TOML server with separated subtables", () => {
    // Given docs declared in a parent table and a subtable after another table
    const existingContent =
      '[mcp_servers.docs]\ncommand = "user-own"\n\n[model]\nname = "x"\n\n[mcp_servers.docs.env]\nTOKEN = "secret"\n';

    // When the bundle chooses its own server / Then Skul fails closed
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
        conflictResolutions: { docs: "use-bundle" },
      }),
    ).toThrow(/subtables separated/);

    // And keeping existing leaves the config unchanged
    const kept = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "keep-existing" },
    });
    expect(kept.content).toBe(existingContent);
    expect(kept.serverNames).toEqual([]);
  });

  it("refuses to replace a TOML server when the managed block separates its subtable", async () => {
    // Given docs above the managed block and its subtable below the block
    const existingContent =
      '[mcp_servers.docs]\ncommand = "user-own"\n\n# >>> SKUL:MCP BEGIN — managed by skul, do not edit\n[mcp_servers.other]\ncommand = "other"\n# <<< SKUL:MCP END\n\n[mcp_servers.docs.env]\nTOKEN = "secret"\n';

    // When the bundle chooses its own server / Then Skul fails closed
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
        conflictResolutions: { docs: "use-bundle" },
      }),
    ).toThrow(/subtables separated/);

    // And the conflict prompt does not offer use-bundle
    const resolver = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));
    const resolutions = await resolveMcpServerConflicts({
      toolName: "codex",
      renderedServers: renderMcpServers({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
      }),
      existingContent,
      configPath: ".codex/config.toml",
      resolveMcpServerConflict: resolver,
    });
    expect(resolver).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".codex/config.toml",
      canUseBundle: false,
    });
    expect(resolutions).toEqual({ docs: "keep-existing" });
  });

  it.each([
    ["CRLF", '# keep me\r\n\r\n[mcp_servers.docs]\r\ncommand = "user-own"\r\n'],
    [
      "missing final newline",
      '# keep me\n\n[mcp_servers.docs]\ncommand = "user-own"',
    ],
  ])("restores %s TOML documents byte-for-byte", (_label, existingContent) => {
    // When the bundle takes over docs and is later removed
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "use-bundle" },
    });
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: merged.content,
      serverNames: merged.serverNames,
      displacedServers: merged.displacedServers,
    });

    // Then the original line endings and trailing newline return exactly
    expect(restored.content).toBe(existingContent);
  });

  it("fails closed when an owned block table gains a user subtable and removes only the block table", () => {
    // Given a managed block for docs with a user subtable added after it
    const block = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
    }).content;
    const existingContent = `${block}\n[mcp_servers.docs.env]\nTOKEN = "secret"\n`;

    // When the owning bundle refreshes / Then it leaves the file untouched
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent,
        ownedServerNames: ["docs"],
      }),
    ).toThrow(/cannot safely replace/);

    // When the bundle is removed / Then its table goes while the user subtable stays
    const removed = subtractMcpConfigServers({
      toolName: "codex",
      existingContent,
      serverNames: ["docs"],
    });
    expect(removed.content).toContain("[mcp_servers.docs.env]");
    expect(removed.content).not.toContain('command = "docs"');
    expect(removed.content).not.toContain("SKUL:MCP BEGIN");
  });

  it("removes an owned TOML server table outside the managed block", () => {
    // Given a file without a managed block that still declares the owned server
    const existingContent =
      '# keep me\n\n[mcp_servers.docs]\ncommand = "bundle"\n\n[mcp_servers.other]\ncommand = "other"\n';

    // When the bundle is removed
    const removed = subtractMcpConfigServers({
      toolName: "codex",
      existingContent,
      serverNames: ["docs"],
    });

    // Then the owned table is removed and unrelated content survives
    expect(removed.content).not.toContain("[mcp_servers.docs]");
    expect(removed.content).toContain("# keep me");
    expect(removed.content).toContain('[mcp_servers.other]\ncommand = "other"');
  });

  it("restores a displaced TOML server below the managed block byte-for-byte", () => {
    // Given a managed block followed by a user server table
    const existingContent =
      '# >>> SKUL:MCP BEGIN — managed by skul, do not edit\n[mcp_servers.other]\ncommand = "o"\n# <<< SKUL:MCP END\n\n[mcp_servers.docs] # user\ncommand = "u"\n';
    const servers = parseMcpConfig({
      mcpServers: { docs: { type: "stdio", command: "bundle" } },
    });

    // When the bundle takes over docs and is later removed
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
      conflictResolutions: { docs: "use-bundle" },
    });
    expect(merged.content).not.toContain('command = "u"');
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: merged.content,
      serverNames: merged.serverNames,
      displacedServers: merged.displacedServers,
    });

    // Then the exact original bytes return
    expect(restored.content).toBe(existingContent);
  });
});

describe("Codex TOML editing", () => {
  const codexServers = (name: string) =>
    parseMcpConfig({
      mcpServers: { [name]: { type: "stdio", command: name } },
    });

  it("accumulates servers from several bundles in one managed block", () => {
    // Given one bundle's servers already written
    const first = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("a"),
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // When a second bundle merges into the same file
    const both = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("b"),
      pluginPaths: PLUGIN_PATHS,
      existingContent: first,
    }).content;

    // Then both tables live inside a single marked block
    expect(both).toContain("[mcp_servers.a]");
    expect(both).toContain("[mcp_servers.b]");
    expect(both.match(/SKUL:MCP BEGIN/g)).toHaveLength(1);
  });

  it("subtracts one bundle's table and keeps the other", () => {
    // Given a block holding two bundles' servers
    const first = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("a"),
      pluginPaths: PLUGIN_PATHS,
    }).content;
    const both = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("b"),
      pluginPaths: PLUGIN_PATHS,
      existingContent: first,
    }).content;

    // When one is subtracted
    const result = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: both,
      serverNames: ["a"],
    });

    // Then only the other remains
    expect(result.emptied).toBe(false);
    expect(result.content).toContain("[mcp_servers.b]");
    expect(result.content).not.toContain("[mcp_servers.a]");
  });

  it("reports a file that held nothing but the managed block as emptied", () => {
    // Given a file Skul created entirely
    const content = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("a"),
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // When its only server is subtracted / Then nothing is left to keep
    expect(
      subtractMcpConfigServers({
        toolName: "codex",
        existingContent: content,
        serverNames: ["a"],
      }),
    ).toEqual({ content: "", emptied: true });
  });

  it("leaves text outside the managed block byte-for-byte intact", () => {
    // Given a hand-maintained config with comments
    const existing = '# keep me\nmodel = "gpt-5"  # inline\n';

    // When servers are merged and then subtracted again
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("a"),
      pluginPaths: PLUGIN_PATHS,
      existingContent: existing,
    }).content;
    const restored = subtractMcpConfigServers({
      toolName: "codex",
      existingContent: merged,
      serverNames: ["a"],
    });

    // Then the original text returns unchanged
    expect(restored.emptied).toBe(false);
    expect(restored.content).toBe(existing);
  });

  it("ignores an unrelated table whose name merely shares a prefix", () => {
    // Given a config declaring a longer, unrelated server name
    const existing = '[mcp_servers.docs-legacy]\ncommand = "other"\n';

    // When a bundle adds a server called "docs"
    const content = mergeMcpConfigDocument({
      toolName: "codex",
      servers: codexServers("docs"),
      pluginPaths: PLUGIN_PATHS,
      existingContent: existing,
    }).content;

    // Then it is not mistaken for a duplicate
    expect(content).toContain("[mcp_servers.docs]");
    expect(content).toContain("[mcp_servers.docs-legacy]");
  });

  it("refuses to create a table the config already declares", () => {
    // Given a config that already declares the same server name
    const existing = '[mcp_servers.docs]\ncommand = "user-own"\n';

    // When a bundle would add it again / Then the duplicate is refused
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: codexServers("docs"),
        pluginPaths: PLUGIN_PATHS,
        existingContent: existing,
      }),
    ).toThrow('MCP server "docs" is already declared');
  });

  it("refuses a server name that cannot be written as a TOML key", () => {
    // Given a server name containing a quote
    const servers = parseMcpConfig({
      mcpServers: { 'bad"name': { type: "stdio", command: "x" } },
    });

    // When it is merged / Then the unsafe name is refused
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers,
        pluginPaths: PLUGIN_PATHS,
      }),
    ).toThrow("cannot be written to a TOML configuration");
  });

  it("escapes string values so quotes and backslashes survive", () => {
    // Given an environment value containing a quote and a backslash
    const servers = parseMcpConfig({
      mcpServers: {
        srv: {
          type: "stdio",
          command: "x",
          env: { TOKEN: 'a"b', WIN: "C:\\tmp" },
        },
      },
    });

    // When it is rendered for Codex
    const content = mergeMcpConfigDocument({
      toolName: "codex",
      servers,
      pluginPaths: PLUGIN_PATHS,
    }).content;

    // Then both characters are escaped in the emitted TOML
    expect(content).toContain('TOKEN = "a\\"b"');
    expect(content).toContain('WIN = "C:\\\\tmp"');
  });
});

describe("TOML table headers", () => {
  const docs = parseMcpConfig({
    mcpServers: { docs: { type: "stdio", command: "docs" } },
  });

  const mergeDocs = (existingContent: string) =>
    mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent,
    });

  it.each([
    ["a bare header", "[mcp_servers.docs]"],
    ["a quoted name", '[mcp_servers."docs"]'],
    ["whitespace inside the brackets", "[ mcp_servers . docs ]"],
    ["a sub-table of the same server", "[mcp_servers.docs.env]"],
    ["a header with a trailing comment", "[mcp_servers.docs] # user docs"],
  ])("refuses a duplicate declared with %s", (_label, header) => {
    // Given a config declaring the same server in one of TOML's spellings
    const existing = `${header}\ncommand = "user-own"\n`;

    // When a bundle would add it again / Then the duplicate is refused
    expect(() => mergeDocs(existing)).toThrow(/"docs" is already declared/);
  });

  it.each([
    ["a longer name", "[mcp_servers.docs-legacy]"],
    ["a different prefix", "[other_servers.docs]"],
  ])("does not mistake %s for the same server", (_label, header) => {
    // Given a config declaring something that is not this server
    const existing = `${header}\ncommand = "other"\n`;

    // When a bundle adds "docs" / Then it is written alongside
    const content = mergeDocs(existing).content;
    expect(content).toContain("[mcp_servers.docs]");
    expect(content).toContain(header);
  });

  it("ignores a header-like line inside a multiline string", () => {
    // Given a multiline string that contains what looks like a server header
    const existing = 'instructions = """\n[mcp_servers.docs]\n"""\n';

    // When a bundle adds "docs" / Then no collision is reported
    const content = mergeDocs(existing).content;
    expect(content).toContain('instructions = """\n[mcp_servers.docs]\n"""');
    expect(content).toContain('[mcp_servers.docs]\ncommand = "docs"');
  });

  it.each([
    '[mcp_servers]\ndocs = { command = "user-own" }\n',
    'mcp_servers.docs.command = "user-own"\n',
    '[[mcp_servers.docs]]\ncommand = "user-own"\n',
  ])("refuses an inline or dotted server declaration %j", (existing) => {
    // Given a valid TOML config declaring "docs" without a server table
    // When a bundle would add "docs" / Then the collision is refused
    expect(() => mergeDocs(existing)).toThrow(/"docs" is already declared/);
  });

  it.each([
    '[mcp_servers]\ndocs = { command = "user-own" }\n',
    'mcp_servers.docs.command = "user-own"\n',
    '[[mcp_servers.docs]]\ncommand = "user-own"\n',
  ])("refuses to replace an unsupported server shape %j", (existing) => {
    // Given a valid TOML config declaring "docs" in an unsupported shape
    // When the user chooses the bundle's server / Then Skul fails closed
    expect(() =>
      mergeMcpConfigDocument({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
        existingContent: existing,
        conflictResolutions: { docs: "use-bundle" },
      }),
    ).toThrow(/cannot safely replace/);
  });

  it("keeps an inline server when the user chooses to keep it", () => {
    // Given a TOML config declaring "docs" as an inline server entry
    const existing = '[mcp_servers]\ndocs = { command = "user-own" }\n';

    // When the user keeps the existing server
    const merged = mergeMcpConfigDocument({
      toolName: "codex",
      servers: docs,
      pluginPaths: PLUGIN_PATHS,
      existingContent: existing,
      conflictResolutions: { docs: "keep-existing" },
    });

    // Then the config is unchanged and no server is owned
    expect(merged.content).toBe(existing);
    expect(merged.serverNames).toEqual([]);
  });

  it("refuses an inline mcp_servers root table", () => {
    // Given a root inline table for mcp_servers
    const existing = 'mcp_servers = { docs = { command = "user-own" } }\n';

    // When a bundle would add a server / Then Skul fails closed
    expect(() => mergeDocs(existing)).toThrow(/inline table/);
  });

  it("prompts for an inline server and allows keeping it", async () => {
    // Given a valid TOML config declaring docs as an inline server
    const existing = '[mcp_servers]\ndocs = { command = "user-own" }\n';
    const resolver = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When conflict resolution runs
    const resolutions = await resolveMcpServerConflicts({
      toolName: "codex",
      renderedServers: renderMcpServers({
        toolName: "codex",
        servers: docs,
        pluginPaths: PLUGIN_PATHS,
      }),
      existingContent: existing,
      configPath: ".codex/config.toml",
      resolveMcpServerConflict: resolver,
    });

    // Then the user is prompted without a replace option and keep-existing is accepted
    expect(resolver).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".codex/config.toml",
      canUseBundle: false,
    });
    expect(resolutions).toEqual({ docs: "keep-existing" });
  });
});

describe("extractMcpOverlay", () => {
  const overlay = { docs: { command: "docs-server" } };

  it("returns the stored overlay unchanged when a JSON document still declares it", () => {
    // Given a document holding the overlay's server plus the user's own
    const content = JSON.stringify({
      mcpServers: { mine: { command: "m" }, ...overlay },
    });

    // When the overlay is read back
    const extracted = extractMcpOverlay({
      toolName: "claude-code",
      content,
      overlay,
    });

    // Then it matches the stored text, so a fingerprint comparison holds
    expect(extracted).toBe(JSON.stringify(overlay));
  });

  it("returns null when a JSON document no longer declares the server", () => {
    // Given a document the user removed Skul's server from
    const content = JSON.stringify({ mcpServers: { mine: { command: "m" } } });

    // When the overlay is read back / Then it reports the shadow inactive
    expect(
      extractMcpOverlay({ toolName: "claude-code", content, overlay }),
    ).toBeNull();
  });

  it("returns a stored TOML overlay declared outside the managed block", () => {
    // Given a Codex config whose server table was replaced in place
    const content = '[mcp_servers.docs]\ncommand = "docs-server"\n';

    // When the overlay is read back / Then it matches the stored text
    expect(extractMcpOverlay({ toolName: "codex", content, overlay })).toBe(
      JSON.stringify(overlay),
    );
  });

  it("reports a changed JSON declaration as different from the stored overlay", () => {
    // Given a document whose copy of the server was edited
    const content = JSON.stringify({ mcpServers: { docs: { command: "x" } } });

    // When the overlay is read back / Then it no longer matches
    expect(
      extractMcpOverlay({ toolName: "claude-code", content, overlay }),
    ).not.toBe(JSON.stringify(overlay));
  });

  it("returns null for a JSON document that no longer parses", () => {
    // Given a document the user broke
    // When the overlay is read back / Then no overlay is claimed
    expect(
      extractMcpOverlay({
        toolName: "claude-code",
        content: "{ broken",
        overlay,
      }),
    ).toBeNull();
  });

  it("round-trips a Codex managed block back to the stored overlay", () => {
    // Given a Codex config Skul merged the overlay into
    const content = mergeRenderedMcpServers({
      toolName: "codex",
      renderedServers: overlay,
      existingContent: '# user comment\nmodel = "gpt-5"\n',
    }).content;

    // When the overlay is read back / Then it matches the stored text
    expect(extractMcpOverlay({ toolName: "codex", content, overlay })).toBe(
      JSON.stringify(overlay),
    );
  });

  it("treats a reformatted Codex block with equivalent values as current", () => {
    // Given a managed block reformatted with different quoting, spacing, and
    // key order
    const reformattedOverlay = {
      docs: {
        command: "docs-server",
        args: ["--mode", "fast"],
        env: { TOKEN: "abc", REGION: "us" },
      },
    };
    const content = `# >>> SKUL:MCP BEGIN — managed by skul, do not edit
[ 'mcp_servers' . "docs" ]
env={ REGION='us', "TOKEN" = "abc" }
args = [ '--mode' , "fast" ]
command='docs-server'
# <<< SKUL:MCP END
`;

    // When the overlay is read back
    const extracted = extractMcpOverlay({
      toolName: "codex",
      content,
      overlay: reformattedOverlay,
    });

    // Then formatting differences do not make its values stale
    expect(extracted).toBe(JSON.stringify(reformattedOverlay));
  });

  it("reports a Codex block with changed values as stale", () => {
    // Given a managed block whose server value was edited
    const content = `# >>> SKUL:MCP BEGIN — managed by skul, do not edit
[mcp_servers.docs]
command = "different-server"
# <<< SKUL:MCP END
`;

    // When the overlay is read back / Then its changed value is reported
    expect(extractMcpOverlay({ toolName: "codex", content, overlay })).toBe(
      JSON.stringify({ docs: { command: "different-server" } }),
    );
  });

  it("reads Codex inline string tables used for remote headers", () => {
    // Given a remote server whose headers are written as a reformatted inline table
    const remoteOverlay = {
      remote: {
        url: "https://example.com/mcp",
        http_headers: { Authorization: "Bearer token", "X-Trace": "abc" },
      },
    };
    const content = `# >>> SKUL:MCP BEGIN — managed by skul, do not edit
[mcp_servers.remote]
http_headers = { 'X-Trace' = 'abc', Authorization="Bearer token" }
url='https://example.com/mcp'
# <<< SKUL:MCP END
`;

    // When the overlay is read back / Then all header values survive parsing
    expect(
      extractMcpOverlay({
        toolName: "codex",
        content,
        overlay: remoteOverlay,
      }),
    ).toBe(JSON.stringify(remoteOverlay));
  });

  it("returns null when a Codex managed value cannot be parsed", () => {
    // Given a managed block with an unterminated string
    const content = `# >>> SKUL:MCP BEGIN — managed by skul, do not edit
[mcp_servers.docs]
command = "unterminated
# <<< SKUL:MCP END
`;

    // When the overlay is read back / Then it is clearly inactive
    expect(
      extractMcpOverlay({ toolName: "codex", content, overlay }),
    ).toBeNull();
  });

  it("returns null when a Codex managed block no longer holds the server", () => {
    // Given a Codex config with nothing of Skul's in it
    // When the overlay is read back / Then it reports the shadow inactive
    expect(
      extractMcpOverlay({
        toolName: "codex",
        content: 'model = "gpt-5"\n',
        overlay,
      }),
    ).toBeNull();
  });
});

describe("MCP dialect coverage", () => {
  it("knows a dialect for exactly the tools that declare an MCP target", () => {
    // Given the tools whose layout declares where MCP configuration lives
    const toolsWithMcpTarget = listToolDefinitions()
      .filter((definition) => definition.targets.mcp)
      .map((definition) => definition.name);

    // When each is checked against the rendering dialects
    const toolsWithDialect = toolsWithMcpTarget.filter(supportsMcpConfig);

    // Then the two sets agree, so no tool can be given a path without a dialect
    expect(toolsWithDialect).toEqual(toolsWithMcpTarget);
    expect(toolsWithMcpTarget.length).toBeGreaterThan(0);
  });

  it("can write globally for exactly the tools the global layout gives a location", () => {
    // Given the tools whose global layout declares where MCP configuration lives
    const globalToolsWithMcpTarget = listGlobalToolDefinitions()
      .filter((definition) => definition.targets.mcp)
      .map((definition) => definition.name);

    // When those are compared with the tools a global install writes for
    // Then no tool can be given a global path Skul has no dialect for, which
    // would otherwise be reported as both skipped and supported at once
    expect(globalMcpCapableToolNames()).toEqual(globalToolsWithMcpTarget);
    expect(globalToolsWithMcpTarget.length).toBeGreaterThan(0);
  });

  it("declares no MCP target for tools it cannot render configuration for", () => {
    // Given every supported tool
    const toolsWithoutDialect = listToolDefinitions().filter(
      (definition) => !supportsMcpConfig(definition.name),
    );

    // When their targets are inspected / Then none claims an MCP location
    expect(
      toolsWithoutDialect.filter((definition) => definition.targets.mcp),
    ).toEqual([]);
  });
});
