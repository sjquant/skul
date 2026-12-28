import fs from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";
import {
  createHomeDir,
  createLinkedWorktree,
  createPromptClientStub,
  createRepository,
  pathExists,
  runGit,
  writeBundleFile,
  writeManifest,
} from "./cli.test-support";
import { run } from "./index";
import * as mcpConfig from "./mcp-config";
import { readRegistryFile } from "./registry";
import { listToolDefinitions } from "./tool-mapping";

const SOURCE = "github.com/acme/bundles";
const BUNDLE = "mcp-bundle";

/** Prefix of the note naming the tools a global install cannot place MCP servers for. */
const MCP_SKIP_NOTE = "MCP servers were skipped";

const MCP_CONFIG = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: {
    docs: {
      type: "stdio",
      command: "docs-server",
      args: ["--root", "${PLUGIN_ROOT}/reference"],
      env: { CACHE_DIR: "${PLUGIN_DATA}/cache" },
    },
    remote: {
      type: "streamable-http",
      url: "https://example.com/mcp",
    },
  },
};

function writeMcpBundle(homeDir: string, config: object = MCP_CONFIG): void {
  writeBundleFile(
    homeDir,
    SOURCE,
    BUNDLE,
    "mcp.json",
    JSON.stringify(config, null, 2),
  );
}

function writeMcpBundleWithSkill(homeDir: string): void {
  writeManifest(homeDir, SOURCE, BUNDLE, {
    name: BUNDLE,
    tools: {
      "claude-code": {
        skills: { path: ".claude/skills" },
        mcp: { path: "mcp.json" },
      },
    },
  });
  writeMcpBundle(homeDir);
  writeBundleFile(
    homeDir,
    SOURCE,
    BUNDLE,
    ".claude/skills/guide/SKILL.md",
    "# guide\n",
  );
}

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/** Runs an action with `console.warn` captured, returning everything it wrote. */
async function captureWarnings(
  action: () => Promise<unknown>,
): Promise<string> {
  const warnings: string[] = [];
  const spy = vi
    .spyOn(console, "warn")
    .mockImplementation((message: unknown) => {
      warnings.push(String(message));
    });

  try {
    await action();
  } finally {
    spy.mockRestore();
  }

  return warnings.join("\n");
}

async function runWithoutConsoleWarnings(
  action: () => Promise<string>,
): Promise<string> {
  const spy = vi.spyOn(console, "warn").mockImplementation(() => {});

  try {
    const output = await action();
    expect(spy).not.toHaveBeenCalled();
    return output;
  } finally {
    spy.mockRestore();
  }
}

function readMcpServers(
  filePath: string,
): Record<string, Record<string, unknown>> {
  const document = readJson(filePath) as {
    mcpServers?: Record<string, Record<string, unknown>>;
  };

  return document.mcpServers ?? {};
}

describe("skul add with an Agent Plugins mcp.json", () => {
  it("materializes each supported tool's MCP configuration in its own location", async () => {
    // Given a cached bundle whose only content is an Agent Plugins mcp.json
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the bundle is added
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then every tool with a known MCP location receives a configuration file
    const mcpPaths = listToolDefinitions()
      .map((definition) => definition.targets.mcp?.path)
      .filter((mcpPath): mcpPath is string => mcpPath !== undefined);
    expect(mcpPaths.length).toBeGreaterThan(0);
    expect(
      mcpPaths.filter(
        (mcpPath) => !pathExists(path.join(cwd, ...mcpPath.split("/"))),
      ),
    ).toEqual([]);
  });

  it("writes each tool's own server key and transport spelling", async () => {
    // Given a bundle declaring a stdio and a streamable-http server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the bundle is added
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then Claude Code gets mcpServers with the http transport name it understands
    expect(readJson(path.join(cwd, ".mcp.json"))).toMatchObject({
      mcpServers: { remote: { type: "http", url: "https://example.com/mcp" } },
    });
    // And Copilot gets the tool allowlist the Agent Host expects
    expect(readJson(path.join(cwd, ".github", "mcp.json"))).toMatchObject({
      mcpServers: {
        remote: {
          type: "http",
          url: "https://example.com/mcp",
          tools: ["*"],
        },
      },
    });
  });

  it("expands plugin placeholders to absolute paths under the Skul state directory", async () => {
    // Given a bundle whose server references ${PLUGIN_ROOT} and ${PLUGIN_DATA}
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the bundle is added
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then both placeholders resolve to the bundle's cache and data directories
    const docs = readMcpServers(path.join(cwd, ".mcp.json")).docs!;
    expect(docs.args).toEqual([
      "--root",
      path.join(
        homeDir,
        ".skul",
        "library",
        ...SOURCE.split("/"),
        BUNDLE,
        "reference",
      ),
    ]);
    expect(docs.env).toEqual({
      CACHE_DIR: path.join(
        homeDir,
        ".skul",
        "data",
        ...SOURCE.split("/"),
        BUNDLE,
        "cache",
      ),
    });
  });

  it("writes only the selected tool's configuration when an agent is targeted", async () => {
    // Given a cached MCP bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When it is added for Cursor only
    await run(["add", SOURCE, BUNDLE, "--agent", "cursor", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then no other tool's MCP configuration is created
    expect(pathExists(path.join(cwd, ".cursor", "mcp.json"))).toBe(true);
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
    expect(pathExists(path.join(cwd, ".vscode", "mcp.json"))).toBe(false);
  });

  it("installs MCP servers without skills when only the mcp item is included", async () => {
    // Given a bundle carrying both a skill and MCP servers
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\n\nReview.\n",
    );

    // When only the mcp item is requested
    await run(
      [
        "add",
        SOURCE,
        BUNDLE,
        "--agent",
        "claude-code",
        "--include",
        "mcp",
        "-y",
      ],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then the MCP configuration lands but the skill does not
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(true);
    expect(pathExists(path.join(cwd, ".claude", "skills", "review"))).toBe(
      false,
    );
  });

  it("leaves MCP servers out when another item is the only one included", async () => {
    // Given a bundle carrying both a skill and MCP servers
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\n\nReview.\n",
    );

    // When only the skill is requested
    await run(
      [
        "add",
        SOURCE,
        BUNDLE,
        "--agent",
        "claude-code",
        "--include",
        "skills/review",
        "-y",
      ],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then no MCP configuration is written
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("removes the MCP configuration it created when the bundle is removed", async () => {
    // Given an added MCP bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the managed configuration file is gone
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("keeps servers the project already had alongside the bundle's own", async () => {
    // Given a project that hand-wrote its own MCP server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );

    // When a bundle targeting the same file is added
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then both the hand-written and the bundle's servers are present
    const servers = readMcpServers(path.join(cwd, ".mcp.json"));
    expect(Object.keys(servers).sort()).toEqual(["docs", "mine", "remote"]);
  });

  it("leaves a restricted configuration's permissions alone when merging into it", async () => {
    // Given an MCP configuration the user restricted to their own account
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const configFile = path.join(cwd, ".mcp.json");
    fs.writeFileSync(
      configFile,
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    fs.chmodSync(configFile, 0o600);

    // When a bundle merges its servers into it
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the replaced file still carries the mode the user set
    expect(fs.statSync(configFile).mode & 0o777).toBe(0o600);
  });

  it("restores the hand-written configuration when the bundle is removed", async () => {
    // Given a project whose own server sits beside an added bundle's servers
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only the user's own server remains, and the file survives
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "mine" },
    });
  });

  it("keeps each bundle's servers independent in the shared file", async () => {
    // Given two bundles that both target Claude Code's single MCP file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // Then both bundles' servers coexist
    expect(
      Object.keys(readMcpServers(path.join(cwd, ".mcp.json"))).sort(),
    ).toEqual(["first", "second"]);

    // When the first bundle is removed
    await run(["remove", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only its own server is subtracted
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      second: { type: "stdio", command: "second" },
    });

    // When the remaining bundle is removed
    await run(["remove", "second", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file Skul originally created is deleted instead of left empty
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("deletes a globally created shared MCP file after its bundles are removed in order", async () => {
    // Given two global bundles sharing a configuration file created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(
        ["add", SOURCE, bundle, "--global", "--agent", "claude-code", "-y"],
        {
          homeDir,
          cwd,
          prompts: createPromptClientStub(),
        },
      );
    }

    // When the creator is removed before the remaining bundle
    await run(["remove", "--global", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pathExists(path.join(homeDir, ".claude.json"))).toBe(true);
    expect(readMcpServers(path.join(homeDir, ".claude.json"))).toEqual({
      second: { type: "stdio", command: "second" },
    });

    // And then the final bundle is removed
    await run(["remove", "--global", "second", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the global file Skul originally created is deleted
    expect(pathExists(path.join(homeDir, ".claude.json"))).toBe(false);
  });

  it("reports a final shared MCP file in a dry run after its creator is removed", async () => {
    // Given two bundles sharing a project MCP file created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }
    await run(["remove", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the final bundle is inspected without changing files
    const output = await run(["remove", "second", "--dry-run"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the dry run names the shared file that actual removal will delete
    expect(output).toContain("Would remove second (1 file(s))");
    expect(output).toContain(".mcp.json");
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(true);
  });

  it("preserves a pre-existing empty global MCP configuration after removal", async () => {
    // Given an empty global configuration that predates Skul
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(path.join(homeDir, ".claude.json"), "{}\n");

    // When a bundle is installed and then removed globally
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );
    await run(["remove", "--global", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the user's empty file remains
    expect(pathExists(path.join(homeDir, ".claude.json"))).toBe(true);
    expect(readJson(path.join(homeDir, ".claude.json"))).toEqual({});
  });

  it("deletes nested MCP directories after global shared bundles are removed", async () => {
    // Given two global Codex bundles sharing a configuration created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--global", "--agent", "codex", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When the creator and then the remaining bundle are removed
    await run(["remove", "--global", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pathExists(path.join(homeDir, ".codex"))).toBe(true);
    await run(["remove", "--global", "second", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then both the configuration and its Skul-created parent directory are gone
    expect(pathExists(path.join(homeDir, ".codex", "config.toml"))).toBe(false);
    expect(pathExists(path.join(homeDir, ".codex"))).toBe(false);
  });

  it("removes an MCP-created parent directory after a later bundle releases its last file", async () => {
    // Given a global Codex MCP file and a later bundle that adds an agent below
    // the same Skul-created parent directory
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeManifest(homeDir, SOURCE, "first", {
      name: "first",
      tools: { codex: { mcp: { path: "mcp.json" } } },
    });
    writeBundleFile(
      homeDir,
      SOURCE,
      "first",
      "mcp.json",
      JSON.stringify({
        mcpServers: { first: { type: "stdio", command: "first" } },
      }),
    );
    writeManifest(homeDir, SOURCE, "second", {
      name: "second",
      tools: { codex: { agents: { path: "agents" } } },
    });
    writeBundleFile(
      homeDir,
      SOURCE,
      "second",
      "agents/reviewer.md",
      "---\nname: reviewer\ndescription: Review changes\n---\n\n# reviewer\n",
    );

    await run(["add", SOURCE, "first", "--global", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    await run(["add", SOURCE, "second", "--global", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the MCP-owning bundle is removed first
    await run(["remove", "--global", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pathExists(path.join(homeDir, ".codex"))).toBe(true);

    // And then the later bundle releases its final file
    await run(["remove", "--global", "second", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the parent directory created for the MCP file is removed too
    expect(pathExists(path.join(homeDir, ".codex"))).toBe(false);
  });

  it("deletes a created shared MCP file when worktree remove --all is used", async () => {
    // Given two project bundles sharing a configuration created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When all bundles are removed at once
    await run(["remove", "--all", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the created shared file is deleted
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("deletes a created shared MCP file when worktree reset is used", async () => {
    // Given two project bundles sharing a configuration created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When all worktree materialization is reset
    await run(["reset", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the created shared file is deleted
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("preserves created MCP ownership when apply materializes a linked worktree", async () => {
    // Given two desired bundles sharing a project MCP file
    const homeDir = createHomeDir();
    const mainWorktree = createRepository();
    const linkedWorktree = createLinkedWorktree(mainWorktree);
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd: mainWorktree,
        prompts: createPromptClientStub(),
      });
    }

    // When the linked worktree materializes both desired bundles
    await run(["apply"], { homeDir, cwd: linkedWorktree });
    await run(["remove", "first", "-y"], {
      homeDir,
      cwd: linkedWorktree,
      prompts: createPromptClientStub(),
    });
    await run(["remove", "second", "-y"], {
      homeDir,
      cwd: linkedWorktree,
      prompts: createPromptClientStub(),
    });

    // Then final removal still deletes the file created during apply
    expect(pathExists(path.join(linkedWorktree, ".mcp.json"))).toBe(false);
  });

  it("deletes a created shared MCP file when global reset is used", async () => {
    // Given two global bundles sharing a configuration created by the first
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(
        ["add", SOURCE, bundle, "--global", "--agent", "claude-code", "-y"],
        {
          homeDir,
          cwd,
          prompts: createPromptClientStub(),
        },
      );
    }

    // When the global installation is reset
    await run(["reset", "--global", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the created shared file is deleted
    expect(pathExists(path.join(homeDir, ".claude.json"))).toBe(false);
  });

  it("preserves unrelated OpenCode settings sharing the config file", async () => {
    // Given an opencode.json holding model and theme settings
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, "opencode.json"),
      JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        model: "anthropic/claude-opus-4",
        theme: "tokyonight",
      }),
    );

    // When a bundle's MCP servers are added for OpenCode
    await run(["add", SOURCE, BUNDLE, "--agent", "opencode", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the unrelated settings survive beside the new mcp block
    const document = readJson(path.join(cwd, "opencode.json")) as Record<
      string,
      unknown
    >;
    expect(document.model).toBe("anthropic/claude-opus-4");
    expect(document.theme).toBe("tokyonight");
    expect(document.mcp).toHaveProperty("docs");
  });

  it("leaves OpenCode's own settings behind after the bundle is removed", async () => {
    // Given OpenCode settings that predate the bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, "opencode.json"),
      JSON.stringify({ model: "anthropic/claude-opus-4" }),
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "opencode", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file remains with the user's settings and no mcp block
    expect(readJson(path.join(cwd, "opencode.json"))).toEqual({
      model: "anthropic/claude-opus-4",
    });
  });

  it("translates a stdio server into OpenCode's local command array", async () => {
    // Given a bundle declaring a stdio server with arguments
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When it is added for OpenCode
    await run(["add", SOURCE, BUNDLE, "--agent", "opencode", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then command and args become one array under OpenCode's local type
    const document = readJson(path.join(cwd, "opencode.json")) as {
      mcp: Record<string, Record<string, unknown>>;
    };
    expect(document.mcp.docs).toMatchObject({
      type: "local",
      enabled: true,
      command: [
        "docs-server",
        "--root",
        path.join(
          homeDir,
          ".skul",
          "library",
          ...SOURCE.split("/"),
          BUNDLE,
          "reference",
        ),
      ],
    });
    expect(document.mcp.remote).toMatchObject({
      type: "remote",
      url: "https://example.com/mcp",
    });
  });

  it("removes one bundle without prompting about another bundle's merge", async () => {
    // Given two bundles sharing Claude Code's MCP file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }
    const prompted: string[] = [];

    // When the first is removed without auto-approval
    await run(["remove", "first"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        confirmManagedFileRemoval: async (conflictPath) => {
          prompted.push(conflictPath);
          return true;
        },
      }),
    });

    // Then the second bundle's merge is not mistaken for tampering
    expect(prompted).toEqual([]);
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toHaveProperty(
      "second",
    );
  });

  it("appends a marked block to Codex's TOML config, preserving what is there", async () => {
    // Given a hand-maintained Codex config with comments and a user's own server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const existing = [
      "# hand-maintained settings",
      'model = "gpt-5"   # inline comment',
      "",
      "[mcp_servers.mine]",
      'command = "my-server"',
      "",
    ].join("\n");
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), existing);

    // When the bundle is added for Codex
    await run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the original text survives byte-for-byte above a marked block
    const merged = fs.readFileSync(
      path.join(cwd, ".codex", "config.toml"),
      "utf8",
    );
    expect(merged.startsWith(existing.trimEnd())).toBe(true);
    expect(merged).toContain("# >>> SKUL:MCP BEGIN");
    expect(merged).toContain("[mcp_servers.docs]");
    expect(merged).toContain('url = "https://example.com/mcp"');
  });

  it("restores Codex's config exactly when the bundle is removed", async () => {
    // Given a Codex config that predates the bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const existing =
      '# keep me\nmodel = "gpt-5"\n\n[mcp_servers.mine]\ncommand = "my-server"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), existing);
    await run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file is back to its original content, comments included
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(existing);
  });

  it("keeps an existing JSON server when the user chooses to keep it", async () => {
    // Given a user configuration that already declares the "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const existing = {
      mcpServers: { docs: { type: "stdio", command: "user-docs" } },
    };
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify(existing, null, 2)}\n`,
    );
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the bundle is added and the user keeps the existing server
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the existing server survives while the bundle's other server is added
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toEqual({
      type: "stdio",
      command: "user-docs",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toHaveProperty(
      "remote",
    );

    // And removal leaves the existing server untouched
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(readJson(path.join(cwd, ".mcp.json"))).toEqual(existing);
  });

  it("preserves edits made while choosing a replacement MCP server", async () => {
    // Given a collision in an untracked configuration
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const file = path.join(cwd, ".mcp.json");
    writeMcpBundle(homeDir);
    fs.writeFileSync(file, '{"mcpServers":{"docs":{"command":"old"}}}');
    const edited = '{"mcpServers":{"docs":{"command":"edited"}}}';

    // When the file changes during the prompt
    const prompts = createPromptClientStub({
      resolveMcpServerConflict: async () => {
        fs.writeFileSync(file, edited);
        return { action: "use-bundle" };
      },
    });

    // Then installation stops without overwriting the edit
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
        homeDir,
        cwd,
        prompts,
      }),
    ).rejects.toThrow(/MCP configuration changed/);
    expect(fs.readFileSync(file, "utf8")).toBe(edited);
  });

  it("restores a displaced JSON server when the bundle is removed", async () => {
    // Given a user configuration that already declares the "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const original = `${JSON.stringify(
      {
        mcpServers: {
          docs: { type: "stdio", command: "user-docs" },
        },
      },
      null,
      2,
    )}\n`;
    fs.writeFileSync(path.join(cwd, ".mcp.json"), original);
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the bundle takes over the existing server
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the bundle's server is written and the collision was resolved once
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      type: "stdio",
      command: "docs-server",
    });

    // And removal restores the displaced server and the original file
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(original);
  });

  it("keeps restoring a displaced server after the bundle is reapplied", async () => {
    // Given a bundle that took over a user's "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const original = `${JSON.stringify(
      { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
      null,
      2,
    )}\n`;
    fs.writeFileSync(path.join(cwd, ".mcp.json"), original);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });

    // When the bundle updates its server and is applied again
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-v2" } },
    });
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the refresh does not ask again and still keeps the displaced entry
    expect(resolveMcpServerConflict).not.toHaveBeenCalled();
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "docs-v2",
    });
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(original);
  });

  it("uses the bundle server with --yes and restores the existing server on removal", async () => {
    // Given a user configuration already declaring the bundle's server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const configPath = path.join(cwd, ".mcp.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
        null,
        2,
      )}\n`,
    );
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the bundle is added with --yes
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the interactive resolver is skipped and the bundle server wins
    expect(resolveMcpServerConflict).not.toHaveBeenCalled();
    expect(readMcpServers(configPath).docs).toMatchObject({
      command: "docs-server",
    });

    // And removal restores the displaced server
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(readMcpServers(configPath).docs).toMatchObject({
      command: "user-docs",
    });
  });

  it("defers Codex restoration while its configuration directory is a symlink", async () => {
    // Given an install that displaced a private server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const options = { homeDir, cwd, prompts: createPromptClientStub() };
    writeMcpBundle(homeDir);
    const directory = path.join(cwd, ".codex");
    const file = path.join(directory, "config.toml");
    fs.mkdirSync(directory);
    const original = '[mcp_servers.docs]\ncommand = "private"\n';
    fs.writeFileSync(file, original);
    await run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], options);

    // When the project directory points outside the repository during removal
    const outside = createHomeDir();
    const otherFile = path.join(outside, "config.toml");
    fs.writeFileSync(otherFile, 'model = "keep"\n');
    fs.renameSync(directory, `${directory}-saved`);
    fs.symlinkSync(outside, directory, "dir");
    await runWithoutConsoleWarnings(() =>
      run(["remove", BUNDLE, "-y"], options),
    );

    // Then the outside file stays untouched and the backup remains available
    expect(fs.readFileSync(otherFile, "utf8")).toBe('model = "keep"\n');
    fs.unlinkSync(directory);
    fs.renameSync(`${directory}-saved`, directory);
    await run(["remove", BUNDLE, "-y"], options);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
  });

  it("restores a displaced Codex server when the bundle is removed", async () => {
    // Given a Codex config that already declares the "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const original =
      '# keep me\nmodel = "gpt-5"\n\n[mcp_servers.docs]\ncommand = "user-own"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), original);
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the bundle takes over the existing server
    await run(["add", SOURCE, BUNDLE, "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the bundle's table replaces the user's without a duplicate
    const merged = fs.readFileSync(
      path.join(cwd, ".codex", "config.toml"),
      "utf8",
    );
    expect(merged).toContain('command = "docs-server"');
    expect(merged).not.toContain('command = "user-own"');
    expect(merged.match(/\[mcp_servers\.docs\]/g)).toHaveLength(1);

    // And removal restores the displaced Codex server
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(original);
  });

  it("keeps an inline Codex server when the prompt only offers keep-existing", async () => {
    // Given a Codex config declaring docs as an unsupported inline entry
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const existing = '[mcp_servers]\ndocs = { command = "user-own" }\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), existing);
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the bundle asks how to resolve the collision
    await run(["add", SOURCE, BUNDLE, "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the prompt marks the declaration unreplaceable and the file survives
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".codex/config.toml",
      canUseBundle: false,
    });
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(existing);
  });

  it("refuses --yes for a Codex declaration that cannot be replaced", async () => {
    // Given a Codex config declaring docs as an unsupported inline entry
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const existing = '[mcp_servers]\ndocs = { command = "user-own" }\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), existing);

    // When the bundle is added with --yes / Then Skul fails closed
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrow(/cannot safely replace/);
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(existing);
  });

  it("keeps restoring a displaced Codex server after the bundle is reapplied", async () => {
    // Given a Codex bundle that took over a user's "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const original =
      '# keep me\n\n[mcp_servers.docs] # user docs\ncommand = "user-own"\n\n# other server\n[mcp_servers.other]\ncommand = "other"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), original);
    await run(["add", SOURCE, BUNDLE, "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });

    // When the bundle updates its server and is applied again
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-v2" } },
    });
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));
    await run(["add", SOURCE, BUNDLE, "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the refresh does not duplicate the table or ask again
    expect(resolveMcpServerConflict).not.toHaveBeenCalled();
    const merged = fs.readFileSync(
      path.join(cwd, ".codex", "config.toml"),
      "utf8",
    );
    expect(merged).toContain('command = "docs-v2"');
    expect(merged.match(/\[mcp_servers\.docs\]/g)).toHaveLength(1);

    // And removal still restores the original table
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(original);
  });

  it("refuses to let another bundle replace a JSON server owned by a bundle", async () => {
    // Given one bundle owns the "docs" server in a shared JSON config
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: {
            docs: { type: "stdio", command: bundle },
          },
        }),
      );
    }
    await run(["add", SOURCE, "one", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When a second bundle declares the same server
    await expect(
      run(["add", SOURCE, "two", "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is declared by both one and two in \.mcp\.json/,
    );

    // Then the first bundle keeps its server
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "one",
    });

    // And the ownership still refuses even after the server disappears from disk
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`,
    );
    await expect(
      run(["add", SOURCE, "two", "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is declared by both one and two in \.mcp\.json/,
    );
  });

  it("refuses to let another bundle replace a Codex server owned by a bundle", async () => {
    // Given one bundle owns the "docs" table in Codex's config
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: {
            docs: { type: "stdio", command: bundle },
          },
        }),
      );
    }
    await run(["add", SOURCE, "one", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When a second bundle declares the same server
    await expect(
      run(["add", SOURCE, "two", "--agent", "codex", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is declared by both one and two in \.codex\/config\.toml/,
    );

    // Then the first bundle keeps its table
    const config = fs.readFileSync(
      path.join(cwd, ".codex", "config.toml"),
      "utf8",
    );
    expect(config).toContain('command = "one"');
    expect(config).not.toContain('command = "two"');
    expect(config.match(/\[mcp_servers\.docs\]/g)).toHaveLength(1);
  });

  it("keeps installed files and servers when a refresh cancels an MCP conflict", async () => {
    // Given an installed bundle with a skill and MCP servers beside a user server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundleWithSkill(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    const configPath = path.join(cwd, ".mcp.json");
    const current = readJson(configPath) as {
      mcpServers: Record<string, unknown>;
    };
    current.mcpServers.extra = { command: "user-extra" };
    fs.writeFileSync(configPath, `${JSON.stringify(current, null, 2)}\n`);

    // When a bundle update introduces a collision and the user cancels
    writeMcpBundle(homeDir, {
      mcpServers: {
        ...MCP_CONFIG.mcpServers,
        extra: { type: "stdio", command: "bundle-extra" },
      },
    });
    const resolveMcpServerConflict = vi.fn(async () => {
      throw new Error("conflict cancelled");
    });
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub({ resolveMcpServerConflict }),
      }),
    ).rejects.toThrowError("conflict cancelled");

    // Then the installed files and old servers remain intact
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "extra",
      configPath: ".mcp.json",
    });
    expect(fs.existsSync(path.join(cwd, ".claude/skills/guide/SKILL.md"))).toBe(
      true,
    );
    const servers = readMcpServers(configPath);
    expect(Object.keys(servers).sort()).toEqual(["docs", "extra", "remote"]);
    expect(servers.docs).toMatchObject({ command: "docs-server" });
    expect(servers.extra).toEqual({ command: "user-extra" });
  });

  it("resolves a new MCP conflict once during refresh and restores both displaced servers", async () => {
    // Given a bundle that displaced docs and then collides with user extra
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const configPath = path.join(cwd, ".mcp.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
        null,
        2,
      )}\n`,
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });
    const current = readJson(configPath) as {
      mcpServers: Record<string, unknown>;
    };
    current.mcpServers.extra = {
      type: "stdio",
      command: "user-extra",
    };
    fs.writeFileSync(configPath, `${JSON.stringify(current, null, 2)}\n`);
    writeMcpBundle(homeDir, {
      mcpServers: {
        ...MCP_CONFIG.mcpServers,
        extra: { type: "stdio", command: "bundle-extra" },
      },
    });
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the bundle refreshes
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the new collision prompts once and overwrites both servers
    expect(resolveMcpServerConflict).toHaveBeenCalledTimes(1);
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "extra",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(configPath).extra).toMatchObject({
      command: "bundle-extra",
    });

    // And removal restores both displaced user servers
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(readJson(configPath)).toEqual({
      mcpServers: {
        docs: { type: "stdio", command: "user-docs" },
        extra: { type: "stdio", command: "user-extra" },
      },
    });
  });

  it("keeps another bundle's server while restoring a displaced JSON server", async () => {
    // Given bundle A displaces docs and bundle B adds beta to the same file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const configPath = path.join(cwd, ".mcp.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
        null,
        2,
      )}\n`,
    );
    for (const [bundle, server] of [
      ["a", "docs"],
      ["b", "beta"],
    ] as const) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: {
            [server]: { type: "stdio", command: bundle },
          },
        }),
      );
    }
    await run(["add", SOURCE, "a", "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });
    await run(["add", SOURCE, "b", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When bundle A is removed
    await run(["remove", "a", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then docs is restored and beta remains
    expect(readMcpServers(configPath)).toEqual({
      docs: { type: "stdio", command: "user-docs" },
      beta: { type: "stdio", command: "b" },
    });
  });

  it("keeps another bundle's server while restoring a displaced Codex server", async () => {
    // Given bundle A displaces docs and bundle B adds beta to Codex's config
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const configPath = path.join(cwd, ".codex", "config.toml");
    const original = '[mcp_servers.docs]\ncommand = "user-docs"\n';
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, original);
    for (const [bundle, server] of [
      ["a", "docs"],
      ["b", "beta"],
    ] as const) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: {
            [server]: { type: "stdio", command: bundle },
          },
        }),
      );
    }
    await run(["add", SOURCE, "a", "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });
    await run(["add", SOURCE, "b", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When bundle A is removed
    await run(["remove", "a", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then docs is restored and beta remains
    const config = fs.readFileSync(configPath, "utf8");
    expect(config).toContain('[mcp_servers.docs]\ncommand = "user-docs"');
    expect(config).toContain('[mcp_servers.beta]\ncommand = "b"');
  });

  it("restores a displaced server after a missing configuration is recreated empty", async () => {
    // Given a bundle displaced docs and MCP removal found the configuration missing
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const configPath = path.join(cwd, ".mcp.json");
    writeMcpBundleWithSkill(homeDir);
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
        null,
        2,
      )}\n`,
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });
    fs.unlinkSync(configPath);

    // When MCP removal fails and a later apply retries the cleanup
    const removed = await runWithoutConsoleWarnings(() =>
      run(["remove", BUNDLE, "--include", "mcp", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );
    expect(removed).toContain("retry");
    const pendingStatus = await run(["status", "--json"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pendingStatus).not.toContain("user-docs");
    fs.writeFileSync(configPath, '{"mcpServers":{}}');
    await run(["apply", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the user's original server is restored and the skill remains
    expect(readMcpServers(configPath)).toEqual({
      docs: { type: "stdio", command: "user-docs" },
    });
    expect(fs.existsSync(path.join(cwd, ".claude/skills/guide/SKILL.md"))).toBe(
      true,
    );
  });

  it("refuses to merge into an MCP configuration that is not valid JSON", async () => {
    // Given a project whose existing MCP configuration is corrupt
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When a bundle is added / Then Skul refuses rather than discarding the file
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /Existing MCP configuration \.mcp\.json is not valid JSON/,
    );
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      "{ broken",
    );
  });

  it("shadows a Git-tracked MCP configuration instead of dirtying the worktree", async () => {
    // Given an MCP configuration the repository commits
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);

    // When a bundle targeting that file is added
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the servers are present on disk beside the committed one
    const servers = readMcpServers(path.join(cwd, ".mcp.json"));
    expect(Object.keys(servers).sort()).toEqual(["docs", "mine", "remote"]);

    // And Git still reports a clean worktree
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("resolves a collision with a committed MCP server", async () => {
    // Given a committed MCP config that already declares the bundle's server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const committed = `${JSON.stringify(
      { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
      null,
      2,
    )}\n`;
    fs.writeFileSync(path.join(cwd, ".mcp.json"), committed);
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the bundle takes over the committed server
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the prompt resolves the collision and the shadow stays clean
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "docs-server",
    });
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");

    // And removal restores the committed server
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      committed,
    );
  });

  it("keeps a committed MCP server when the user chooses to keep it", async () => {
    // Given a committed MCP config that already declares the bundle's server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const committed =
      '{"mcpServers":{"docs":{"type":"stdio","command":"user-docs"}}}\n';
    fs.writeFileSync(path.join(cwd, ".mcp.json"), committed);
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the bundle skips its colliding server
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the committed server, formatting, and clean worktree are preserved
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "user-docs",
    });
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      committed,
    );
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("keeps committed MCP servers when a tracked refresh chooses keep-existing", async () => {
    // Given a materialized bundle whose MCP config was later committed
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundleWithSkill(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    const configPath = path.join(cwd, ".mcp.json");
    const committed = fs.readFileSync(configPath, "utf8");
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit mcp config"]);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      ".claude/skills/guide/SKILL.md",
      "# guide updated\n",
    );
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the bundle refreshes and the user keeps both committed servers
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the committed file stays untouched and the worktree stays clean
    expect(resolveMcpServerConflict).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(configPath, "utf8")).toBe(committed);
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("refuses a tracked overlay over another bundle's materialized MCP config", async () => {
    // Given bundle a materialized an untracked config that was later committed
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const configPath = path.join(cwd, ".mcp.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify(
        { mcpServers: { mine: { command: "m" } } },
        null,
        2,
      )}\n`,
    );
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit materialized config"]);
    writeBundleFile(
      homeDir,
      SOURCE,
      "other",
      "mcp.json",
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "other" } },
      }),
    );

    // When another bundle attempts to shadow the same committed file
    await expect(
      run(["add", SOURCE, "other", "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /Cannot shadow the tracked file \.mcp\.json for other because it is already managed by mcp-bundle/,
    );

    // Then the original materialized server remains intact
    expect(readMcpServers(configPath).docs).toMatchObject({
      command: "docs-server",
    });
  });

  it("installs a tracked MCP bundle's other items when all servers are kept", async () => {
    // Given bundle a materialized and committed the shared MCP config
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit materialized config"]);
    writeManifest(homeDir, SOURCE, "other", {
      name: "other",
      tools: {
        "claude-code": {
          skills: { path: ".claude/skills" },
          mcp: { path: "mcp.json" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      SOURCE,
      "other",
      "mcp.json",
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "other" } },
      }),
    );
    writeBundleFile(
      homeDir,
      SOURCE,
      "other",
      ".claude/skills/guide/SKILL.md",
      "# guide\n",
    );
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "keep-existing" as const,
    }));

    // When the second bundle keeps the existing server
    await run(["add", SOURCE, "other", "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the file is untouched and the skill is installed
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".mcp.json",
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "docs-server",
    });
    expect(fs.existsSync(path.join(cwd, ".claude/skills/guide/SKILL.md"))).toBe(
      true,
    );
  });

  it("reports a resolved tracked Codex collision as active", async () => {
    // Given a committed Codex config declaring the bundle's server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    const committed = '[mcp_servers.docs]\ncommand = "user-docs"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), committed);
    runGit(cwd, ["add", ".codex/config.toml"]);
    runGit(cwd, ["commit", "-m", "add codex config"]);

    // When the bundle takes over the committed server
    await run(["add", SOURCE, BUNDLE, "--agent", "codex"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });

    // Then the shadow is applied and status reports it as active and fresh
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toContain('command = "docs-server"');
    const status = JSON.parse(
      await run(["status", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ) as {
      worktree: {
        shadowed_files: Record<
          string,
          { overlays: Array<{ active: boolean; overlay_fresh: boolean }> }
        >;
      };
    };
    expect(
      status.worktree.shadowed_files[".codex/config.toml"]?.overlays,
    ).toEqual([expect.objectContaining({ active: true, overlay_fresh: true })]);
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("refuses duplicate tracked overlays before prompting when HEAD also declares the server", async () => {
    // Given one bundle shadows committed docs and a second declares docs too
    const homeDir = createHomeDir();
    const cwd = createRepository();
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify(
        { mcpServers: { docs: { type: "stdio", command: "user-docs" } } },
        null,
        2,
      )}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: {
            docs: { type: "stdio", command: bundle },
          },
        }),
      );
    }
    await run(["add", SOURCE, "one", "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({
        resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
      }),
    });
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the second bundle is added
    await expect(
      run(["add", SOURCE, "two", "--agent", "claude-code"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub({ resolveMcpServerConflict }),
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is declared by both one and two in \.mcp\.json/,
    );

    // Then no conflicting prompt was shown and the first bundle stays applied
    expect(resolveMcpServerConflict).not.toHaveBeenCalled();
    expect(readMcpServers(path.join(cwd, ".mcp.json")).docs).toMatchObject({
      command: "one",
    });
  });

  it("merges a second bundle into a tracked MCP configuration another bundle already shadows", async () => {
    // Given a committed MCP config already shadowed by one bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
    }
    await run(["add", SOURCE, "one", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When a second bundle shadows the same committed file
    await run(["add", SOURCE, "two", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then both overlays sit on the committed base, and Git still sees no change
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
      one: { type: "stdio", command: "one" },
      two: { type: "stdio", command: "two" },
    });
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("refuses two bundles declaring the same server in a tracked MCP configuration", async () => {
    // Given a committed MCP config and two bundles that both declare "docs"
    const homeDir = createHomeDir();
    const cwd = createRepository();
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { docs: { type: "stdio", command: bundle } },
        }),
      );
    }
    await run(["add", SOURCE, "one", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the second bundle would claim the same server name
    await expect(
      run(["add", SOURCE, "two", "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is declared by both one and two in \.mcp\.json/,
    );

    // Then the first bundle keeps the server, exactly as on an untracked file
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
      docs: { type: "stdio", command: "one" },
    });
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("tells a dry run apart from removal when another bundle keeps shadowing the file", async () => {
    // Given a committed MCP config shadowed by two bundles
    const homeDir = createHomeDir();
    const cwd = createRepository();
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When a removal is previewed
    const output = await run(["remove", "one", "--dry-run"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file is reported as rewritten, not as removed
    expect(output).toContain("Would remove one (0 file(s))");
    expect(output).toContain("Would keep shadowing without one (1 file(s))");
    expect(output).toContain("  .mcp.json");
  });

  it("restores the remaining overlay when one of two bundles shadowing a tracked MCP configuration is removed", async () => {
    // Given a committed MCP config shadowed by two bundles
    const homeDir = createHomeDir();
    const cwd = createRepository();
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    for (const bundle of ["one", "two"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When the first bundle is removed
    await run(["remove", "one"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only its servers leave; the other bundle keeps shadowing the file
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
      two: { type: "stdio", command: "two" },
    });
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");

    // And removing the last bundle gives the committed file back
    await run(["remove", "two"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
    });
  });

  it("suspends and refreshes a shadowed MCP configuration around a HEAD change", async () => {
    // Given a shadowed MCP configuration
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const committed = `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`;
    fs.writeFileSync(path.join(cwd, ".mcp.json"), committed);
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the shadow is suspended for a Git operation
    await run(["shadow", "--suspend"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the committed content is back so Git can move HEAD safely
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
    });

    // When the committed base then changes upstream and the shadow refreshes
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "upstream" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "upstream change"]);
    await run(["shadow", "--refresh"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the bundle's servers are replayed onto the new base, still clean
    const servers = readMcpServers(path.join(cwd, ".mcp.json"));
    expect(servers.mine).toEqual({ command: "upstream" });
    expect(servers).toHaveProperty("docs");
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("shadows and restores a Git-tracked Codex TOML configuration", async () => {
    // Given a committed Codex config with a hand-maintained comment
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const committed = '# keep me\nmodel = "gpt-5"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), committed);
    runGit(cwd, ["add", ".codex/config.toml"]);
    runGit(cwd, ["commit", "-m", "add codex config"]);

    // When a bundle is added for Codex
    await run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the servers are on disk and Git still sees a clean worktree
    const merged = fs.readFileSync(
      path.join(cwd, ".codex", "config.toml"),
      "utf8",
    );
    expect(merged).toContain("[mcp_servers.docs]");
    expect(merged.slice(0, committed.trimEnd().length)).toBe(
      committed.trimEnd(),
    );
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("restores a Git-tracked Codex TOML configuration byte-for-byte on remove", async () => {
    // Given a committed Codex config a bundle has been shadowed onto
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const committed = '# keep me\nmodel = "gpt-5"\n';
    fs.mkdirSync(path.join(cwd, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".codex", "config.toml"), committed);
    runGit(cwd, ["add", ".codex/config.toml"]);
    runGit(cwd, ["commit", "-m", "add codex config"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the committed text is back exactly as it was
    expect(
      fs.readFileSync(path.join(cwd, ".codex", "config.toml"), "utf8"),
    ).toBe(committed);
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("restores the committed MCP configuration when the bundle is removed", async () => {
    // Given a committed MCP configuration shadowed by a bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const committed = `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`;
    fs.writeFileSync(path.join(cwd, ".mcp.json"), committed);
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the committed content is back and the worktree is clean
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      committed,
    );
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("writes Claude Code's user-scope MCP configuration for a global install", async () => {
    // Given a cached MCP bundle and a home directory used as the global root
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the bundle is installed globally
    const output = await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );

    // Then the servers land in ~/.claude.json, not in the project-scoped location
    expect(
      Object.keys(readMcpServers(path.join(homeDir, ".claude.json"))).sort(),
    ).toEqual(["docs", "remote"]);
    expect(pathExists(path.join(homeDir, ".mcp.json"))).toBe(false);
    expect(output).not.toContain(MCP_SKIP_NOTE);
  });

  it("installs MCP servers for a global Cline install", async () => {
    // Given a portable MCP bundle with a skill Cline can install
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\nReview code.\n",
    );

    // When the bundle is installed globally for Cline
    const output = await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "cline", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then the skill and both MCP servers are installed in Cline's user scope
    expect(
      pathExists(path.join(homeDir, ".cline/skills/review/SKILL.md")),
    ).toBe(true);
    expect(
      Object.keys(
        readMcpServers(
          path.join(homeDir, ".cline/data/settings/cline_mcp_settings.json"),
        ),
      ).sort(),
    ).toEqual(["docs", "remote"]);
    expect(output).not.toContain(MCP_SKIP_NOTE);
  });

  it.each([
    ["by default", []],
    ["by item selection", ["--include", "mcp"]],
  ] as const)("rejects a project Cline MCP-only install %s", async (_selection, itemFlags) => {
    // Given a portable MCP bundle and a project without a Cline MCP target
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the project install selects only MCP servers for Cline
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "cline", ...itemFlags, "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrow("No project MCP target for cline");

    // Then the project does not acquire a false Cline MCP installation
    expect(pathExists(path.join(cwd, ".cline/mcp.json"))).toBe(false);
  });

  it("reports skipped Cline MCP servers while installing its project skill", async () => {
    // Given a bundle containing a Cline skill and portable MCP declarations
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\nReview code.\n",
    );

    // When the bundle is installed in project scope
    const output = await run(
      ["add", SOURCE, BUNDLE, "--agent", "cline", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );

    // Then the skill is installed and the MCP omission is explicit
    expect(pathExists(path.join(cwd, ".cline/skills/review/SKILL.md"))).toBe(
      true,
    );
    expect(output).toContain(`${MCP_SKIP_NOTE} for cline`);
  });

  it.each([
    ["project", [], ".zcode/config.json"],
    ["global", ["--global"], ".zcode/cli/config.json"],
  ] as const)("installs and removes ZCode MCP servers at %s scope", async (_scope, flags, configPath) => {
    // Given a bundle with portable MCP declarations
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When it is installed for ZCode
    await run(["add", SOURCE, BUNDLE, ...flags, "--agent", "zcode", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the servers appear in ZCode's native nested configuration
    const root = flags.length > 0 ? homeDir : cwd;
    const config = JSON.parse(
      fs.readFileSync(path.join(root, configPath), "utf8"),
    );
    expect(Object.keys(config.mcp.servers).sort()).toEqual(["docs", "remote"]);
    expect(config.mcp.servers.remote.type).toBe("http");

    // When the bundle is removed, its created configuration is deleted
    await run(["remove", BUNDLE, ...flags, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pathExists(path.join(root, configPath))).toBe(false);
  });

  it.each([
    ["project", [], ".zcode/config.json"],
    ["global", ["--global"], ".zcode/cli/config.json"],
  ] as const)("preserves ZCode's generic MCP servers at %s scope", async (_scope, flags, configPath) => {
    // Given servers that ZCode currently loads from its generic fallback
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const root = flags.length > 0 ? homeDir : cwd;
    writeMcpBundle(homeDir);
    fs.mkdirSync(path.join(root, ".agents"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".agents/mcp.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine-server" } } }),
    );

    // When Skul tries to add a native ZCode MCP server
    await expect(
      run(["add", SOURCE, BUNDLE, ...flags, "--agent", "zcode", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrow(".agents/mcp.json already has servers");

    // Then the native file cannot hide the user's existing server
    expect(pathExists(path.join(root, configPath))).toBe(false);
    expect(
      JSON.parse(fs.readFileSync(path.join(root, ".agents/mcp.json"), "utf8"))
        .mcpServers.mine.command,
    ).toBe("mine-server");
  });

  it("appends a marked block to the user-scope Codex config for a global install", async () => {
    // Given a hand-maintained ~/.codex/config.toml carrying the user's own server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const existing =
      '# keep me\nmodel = "gpt-5"\n\n[mcp_servers.mine]\ncommand = "my-server"\n';
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), existing);

    // When the bundle is installed globally for Codex
    await run(["add", SOURCE, BUNDLE, "--global", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the bundle's block is appended below what was already there
    const merged = fs.readFileSync(
      path.join(homeDir, ".codex", "config.toml"),
      "utf8",
    );
    expect(merged).toContain("# keep me");
    expect(merged).toContain("[mcp_servers.docs]");
    expect(merged.indexOf("# >>> SKUL:MCP BEGIN")).toBeGreaterThan(
      merged.indexOf("[mcp_servers.mine]"),
    );
  });

  it("subtracts exactly what a global install merged into the user's own configuration", async () => {
    // Given a ~/.claude.json holding the user's own server and unrelated settings
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({
        numStartups: 7,
        mcpServers: { mine: { command: "mine" } },
      }),
    );
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );
    // And the bundle's servers now sit alongside the user's own
    expect(
      Object.keys(readMcpServers(path.join(homeDir, ".claude.json"))).sort(),
    ).toEqual(["docs", "mine", "remote"]);

    // When the bundle is removed globally
    await run(["remove", "--global", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only the bundle's servers are gone and the rest of the file survives
    expect(readJson(path.join(homeDir, ".claude.json"))).toEqual({
      numStartups: 7,
      mcpServers: { mine: { command: "mine" } },
    });
  });

  it("restores the user-scope Codex config exactly when the global install is removed", async () => {
    // Given a Codex config that predates a global install
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const existing =
      '# keep me\nmodel = "gpt-5"\n\n[mcp_servers.mine]\ncommand = "my-server"\n';
    fs.mkdirSync(path.join(homeDir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(homeDir, ".codex", "config.toml"), existing);
    await run(["add", SOURCE, BUNDLE, "--global", "--agent", "codex", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the bundle is removed globally
    await run(["remove", "--global", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file is back to its original content, comments included
    expect(
      fs.readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8"),
    ).toBe(existing);
  });

  it("merges into OpenCode's user config without disturbing the settings beside it", async () => {
    // Given a ~/.config/opencode/opencode.json holding the user's model choice
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const configFile = path.join(
      homeDir,
      ".config",
      "opencode",
      "opencode.json",
    );
    fs.mkdirSync(path.dirname(configFile), { recursive: true });
    fs.writeFileSync(
      configFile,
      JSON.stringify({ model: "anthropic/claude-opus-5" }),
    );

    // When the bundle is installed globally for OpenCode and then removed
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "opencode", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );
    // And the servers arrive under OpenCode's own key, in its own dialect
    const merged = readJson(configFile) as {
      mcp: Record<string, { type: string }>;
    };
    expect(Object.keys(merged.mcp).sort()).toEqual(["docs", "remote"]);
    expect(merged.mcp.docs!.type).toBe("local");

    await run(["remove", "--global", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the user's own settings are all that is left
    expect(readJson(configFile)).toEqual({ model: "anthropic/claude-opus-5" });
  });

  it("writes Antigravity's user-scope MCP configuration in its own vocabulary", async () => {
    // Given a cached MCP bundle and a home directory used as the global root
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);

    // When the bundle is installed globally for Antigravity
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "antigravity", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then the servers land under ~/.gemini/config, with the remote endpoint
    // spelled `serverUrl` — Antigravity rejects the `url` spelling
    const configFile = path.join(
      homeDir,
      ".gemini",
      "config",
      "mcp_config.json",
    );
    const servers = readMcpServers(configFile);
    expect(Object.keys(servers).sort()).toEqual(["docs", "remote"]);
    expect(servers.remote).toEqual({ serverUrl: "https://example.com/mcp" });

    // And removing the bundle takes the file Skul created with it
    await run(["remove", "--global", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(pathExists(configFile)).toBe(false);
  });

  it("installs Copilot into its own home directory, not its project layout", async () => {
    // Given a bundle carrying both a skill and MCP servers
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\n\nReview.\n",
    );

    // When it is installed globally for Copilot
    const output = await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "copilot", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then everything lands under ~/.copilot, and nothing is reported as skipped
    expect(pathExists(path.join(homeDir, ".copilot", "skills", "review"))).toBe(
      true,
    );
    expect(pathExists(path.join(homeDir, ".github", "skills"))).toBe(false);
    expect(output).not.toContain(MCP_SKIP_NOTE);

    // And the servers use the Agent Host's vocabulary
    const config = readJson(
      path.join(homeDir, ".copilot", "mcp-config.json"),
    ) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(Object.keys(config.mcpServers).sort()).toEqual(["docs", "remote"]);
    expect(config.mcpServers.docs).toMatchObject({
      type: "local",
      tools: ["*"],
    });
    expect(config).not.toHaveProperty("servers");
  });

  it("drops a server the bundle no longer declares when a global install is repeated", async () => {
    // Given a bundle installed globally beside a server the user added themselves
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // When the bundle withdraws one server and is installed globally again
    writeMcpBundle(homeDir, {
      mcpServers: {
        remote: { type: "streamable-http", url: "https://example.com/mcp" },
      },
    });
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // Then the withdrawn server is gone and the user's own is left alone
    expect(
      Object.keys(readMcpServers(path.join(homeDir, ".claude.json"))).sort(),
    ).toEqual(["mine", "remote"]);
  });

  it("restores a displaced global server when the global bundle is removed", async () => {
    // Given a global user config that already declares the "docs" server
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const original = {
      mcpServers: { docs: { type: "stdio", command: "user-docs" } },
    };
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      `${JSON.stringify(original, null, 2)}\n`,
    );
    const resolveMcpServerConflict = vi.fn(async () => ({
      action: "use-bundle" as const,
    }));

    // When the global bundle takes over the server
    await run(["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub({ resolveMcpServerConflict }),
    });

    // Then the bundle's server is written
    expect(resolveMcpServerConflict).toHaveBeenCalledWith({
      serverName: "docs",
      configPath: ".claude.json",
    });
    expect(
      readMcpServers(path.join(homeDir, ".claude.json")).docs,
    ).toMatchObject({ command: "docs-server" });

    // And removal restores the displaced global server
    await run(["remove", BUNDLE, "--global", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(homeDir, ".claude.json"), "utf8")),
    ).toEqual(original);
  });

  it("subtracts a global bundle's servers from the user's own file on remove --all", async () => {
    // Given a globally installed bundle sharing ~/.claude.json with the user
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // When every global bundle is removed at once
    await run(["remove", "--global", "--all", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only the user's own server is left behind
    expect(readJson(path.join(homeDir, ".claude.json"))).toEqual({
      mcpServers: { mine: { command: "mine" } },
    });
  });

  it("subtracts a global bundle's servers from the user's own file on reset --global", async () => {
    // Given a globally installed bundle sharing ~/.claude.json with the user
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(homeDir, ".claude.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      { homeDir, cwd, prompts: createPromptClientStub() },
    );

    // When the global installation is reset
    await run(["reset", "--global", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only the user's own server is left behind
    expect(readJson(path.join(homeDir, ".claude.json"))).toEqual({
      mcpServers: { mine: { command: "mine" } },
    });
  });

  it("reports the offending server when the bundle's mcp.json is invalid", async () => {
    // Given a bundle whose mcp.json declares an unsupported transport
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { bad: { type: "websocket", url: "ws://example.com" } },
    });

    // When the bundle is added / Then the failure names the invalid field
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(/mcpServers\.bad\.type/);
  });

  it("names the source file when the bundle's mcp.json is not valid JSON", async () => {
    // Given a bundle whose mcp.json is truncated
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeBundleFile(homeDir, SOURCE, BUNDLE, "mcp.json", '{"mcpServers":');

    // When the bundle is added / Then the failure identifies the offending file
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(/Invalid mcp\.json/);
  });

  it("keeps a native .mcp.json in the bundle scoped to Claude Code", async () => {
    // Given a bundle that pre-authored Claude Code's native MCP file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      ".mcp.json",
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-server" } },
      }),
    );

    // When the bundle is added
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only Claude Code's configuration is materialized
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(true);
    expect(pathExists(path.join(cwd, ".cursor", "mcp.json"))).toBe(false);
  });

  it.each([
    [
      "qwen",
      ".qwen",
      "settings.json",
      { mcpServers: { docs: { command: "docs-server" } } },
    ],
    [
      "kimi",
      ".kimi-code",
      "mcp.json",
      { mcpServers: { docs: { command: "docs-server" } } },
    ],
    [
      "zcode",
      ".zcode",
      "config.json",
      { mcp: { servers: { docs: { command: "docs-server" } } } },
    ],
  ] as const)("installs %s skills without parsing native MCP settings as portable declarations", async (tool, directory, configFile, nativeConfig) => {
    // Given a native skill and MCP settings without Agent Plugins type fields
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      `${directory}/skills/review/SKILL.md`,
      "---\nname: review\ndescription: Review code\n---\nReview code.\n",
    );
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      `${directory}/${configFile}`,
      JSON.stringify(nativeConfig),
    );

    // When the bundle is added for the selected tool
    await run(["add", SOURCE, BUNDLE, "--agent", tool, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the skill is installed without parsing or copying the native settings
    expect(
      pathExists(path.join(cwd, directory, "skills/review/SKILL.md")),
    ).toBe(true);
    expect(pathExists(path.join(cwd, directory, configFile))).toBe(false);
  });

  it("hides the materialized MCP configuration from Git status", async () => {
    // Given an added MCP bundle in a repository
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the exclude file is read
    const excludeFile = fs.readFileSync(
      path.join(cwd, ".git", "info", "exclude"),
      "utf8",
    );

    // Then the exact path is excluded and Git reports nothing to commit
    expect(excludeFile.split("\n")).toContain(".mcp.json");
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("checks a committed configuration back out of HEAD when the bundle is removed", async () => {
    // Given a materialized configuration force-added past the exclude entry,
    // since edited by hand so a restore has something to undo
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit the materialized config"]);
    const committedContent = fs.readFileSync(
      path.join(cwd, ".mcp.json"),
      "utf8",
    );
    fs.writeFileSync(path.join(cwd, ".mcp.json"), '{ "mcpServers": {} }\n');

    // When the bundle is removed
    const removeOutput = await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the committed content is back, byte for byte
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      committedContent,
    );

    // And the path is reported, alongside the edit that was replaced
    expect(removeOutput).toContain(
      "checked out from HEAD instead of deleted: .mcp.json",
    );
    expect(removeOutput).toContain("git rm --cached .mcp.json");

    // And no other tool's configuration survived, leaving the worktree clean
    expect(pathExists(path.join(cwd, ".cursor", "mcp.json"))).toBe(false);
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("restores a committed configuration the user has already deleted", async () => {
    // Given a committed configuration deleted from the worktree
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit the materialized config"]);
    fs.rmSync(path.join(cwd, ".mcp.json"));

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the pending deletion is resolved rather than carried forward
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(true);
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("leaves a committed configuration modified while another bundle owns servers in it", async () => {
    // Given two bundles sharing a committed configuration
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    writeBundleFile(
      homeDir,
      SOURCE,
      "other-bundle",
      "mcp.json",
      JSON.stringify(
        { mcpServers: { other: { type: "stdio", command: "other" } } },
        null,
        2,
      ),
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    await run(["add", SOURCE, "other-bundle", "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit the shared config"]);

    // When only one of them is removed
    const removeOutput = await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the surviving bundle keeps its server and the change is explained
    expect(Object.keys(readMcpServers(path.join(cwd, ".mcp.json")))).toEqual([
      "other",
    ]);
    expect(removeOutput).toContain("left modified");
    expect(removeOutput).toContain(".mcp.json");
  });

  it("names every committed configuration on apply, and nothing else", async () => {
    // Given two of the materialized configurations committed, and an
    // unrelated committed file that Skul never wrote
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json", ".cursor/mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit two materialized configs"]);

    // When the bundles are applied
    const applyWarnings = await captureWarnings(() =>
      run(["apply", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then both committed paths are named, in order, and README.md is not
    expect(applyWarnings).toContain(
      "but written by Skul: .cursor/mcp.json, .mcp.json",
    );
    expect(applyWarnings).toContain(
      "git rm --cached .cursor/mcp.json .mcp.json",
    );
    expect(applyWarnings).not.toContain("README.md");
  });

  it("stays silent about a committed configuration during a dry run", async () => {
    // Given a committed materialized configuration
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit the materialized config"]);

    // When apply runs as a dry run
    const applyWarnings = await captureWarnings(() =>
      run(["apply", "--dry-run"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then a preview reports nothing about the committed file
    expect(applyWarnings).toBe("");
  });

  it("warns on add that a previously materialized configuration is committed", async () => {
    // Given a committed MCP configuration from an earlier add
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    runGit(cwd, ["add", "-f", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit the materialized config"]);
    writeBundleFile(
      homeDir,
      SOURCE,
      "skills-bundle",
      "skills/review/SKILL.md",
      "---\nname: review\ndescription: Review code\n---\n\nReview.\n",
    );

    // When an unrelated bundle is added
    const addWarnings = await captureWarnings(() =>
      run(["add", SOURCE, "skills-bundle", "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then the committed configuration is still called out
    expect(addWarnings).toContain("but written by Skul: .mcp.json");
    expect(addWarnings).toContain("git rm --cached .mcp.json");
  });

  it("keeps a configuration Skul did not create when its last server leaves", async () => {
    // Given an empty configuration file the project already had
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(path.join(cwd, ".mcp.json"), '{"mcpServers": {}}\n');

    // When a bundle is added and removed again
    for (const argv of [
      ["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"],
      ["remove", BUNDLE, "-y"],
    ]) {
      await run(argv, { homeDir, cwd, prompts: createPromptClientStub() });
    }

    // Then the user's file is still there, holding none of Skul's servers
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(true);
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({});
  });

  it("removes a bundle's servers from a pre-existing file when only its MCP item is removed", async () => {
    // Given a bundle with MCP and skills content merged into a user-owned file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundleWithSkill(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { mine: { command: "mine" } } }),
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When only the MCP item is removed
    await run(["remove", BUNDLE, "--include", "mcp", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the user-owned config keeps its server and the skill remains active
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "mine" },
    });
    expect(
      pathExists(path.join(cwd, ".claude", "skills", "guide", "SKILL.md")),
    ).toBe(true);
  });

  it("keeps a second bundle's servers when the bundle that created the file goes", async () => {
    // Given two bundles sharing a file the first one created
    const homeDir = createHomeDir();
    const cwd = createRepository();
    for (const bundle of ["first", "second"]) {
      writeBundleFile(
        homeDir,
        SOURCE,
        bundle,
        "mcp.json",
        JSON.stringify({
          mcpServers: { [bundle]: { type: "stdio", command: bundle } },
        }),
      );
      await run(["add", SOURCE, bundle, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      });
    }

    // When the bundle that created the file is removed
    await run(["remove", "first", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the other bundle's server survives, still hidden from Git
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      second: { type: "stdio", command: "second" },
    });
    expect(
      fs
        .readFileSync(path.join(cwd, ".git", "info", "exclude"), "utf8")
        .split("\n"),
    ).toContain(".mcp.json");
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("subtracts servers merged into a user-owned file on remove --all", async () => {
    // Given a bundle merged into a configuration the project already had
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When every bundle is removed at once
    await run(["remove", "--all", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then only the user's own server is left
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      mine: { command: "m" },
    });
  });

  it("writes nothing at all when one tool's configuration cannot be merged", async () => {
    // Given a project whose Copilot configuration carries a JSONC comment
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.mkdirSync(path.join(cwd, ".github"), { recursive: true });
    fs.writeFileSync(
      path.join(cwd, ".github", "mcp.json"),
      '{\n  // a comment\n  "mcpServers": {}\n}\n',
    );

    // When the bundle is added for every tool / Then it fails
    await expect(
      run(["add", SOURCE, BUNDLE, "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(/\.github\/mcp\.json is not valid JSON/);

    // And no other tool's configuration was left behind unrecorded
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
    expect(pathExists(path.join(cwd, ".cursor"))).toBe(false);
    expect(pathExists(path.join(cwd, ".codex"))).toBe(false);
    expect(pathExists(path.join(cwd, "opencode.json"))).toBe(false);
  });

  describe.each([
    { scope: "project", flags: [] as string[], config: ".mcp.json" },
    { scope: "global", flags: ["--global"], config: ".claude.json" },
  ])("pending MCP cleanup ($scope)", ({ flags, config }) => {
    it("keeps failed partial-removal ownership until a later retry", async () => {
      // Given an installed bundle whose MCP configuration no longer parses
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      fs.writeFileSync(path.join(root, config), "{ broken");

      // When only its MCP item is removed
      await runWithoutConsoleWarnings(() =>
        run(["remove", BUNDLE, ...flags, "--include", "mcp", "-y"], context),
      );
      // Then the servers stay pending and the skill stays installed
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      expect(
        (flags.length ? status.materialized : status.worktree)
          .pending_mcp_cleanup,
      ).toEqual({
        [BUNDLE]: [
          { tool: "claude-code", path: config, servers: ["docs", "remote"] },
        ],
      });
      expect(pathExists(path.join(root, ".claude/skills/guide/SKILL.md"))).toBe(
        true,
      );

      // When the file is repaired and the whole bundle is removed
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({
          mcpServers: { docs: { command: "docs" }, mine: { command: "mine" } },
        }),
      );
      await run(["remove", BUNDLE, ...flags, "-y"], context);
      // Then only the user's server remains
      expect(readMcpServers(path.join(root, config))).toEqual({
        mine: { command: "mine" },
      });
    });

    it("reports removed bundles as pending cleanup, including paths and server names", async () => {
      // Given a bundle removed while its MCP configuration did not parse
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      fs.writeFileSync(path.join(root, config), "{ broken");
      const removed = await runWithoutConsoleWarnings(() =>
        run(["remove", BUNDLE, ...flags, "-y"], context),
      );
      expect(removed).toContain("retry");

      // When status is read as text and JSON
      const output = await run(["status", ...flags], context);
      // Then the bundle is reported only as pending cleanup
      expect(output).toContain("Materialized: no");
      expect(output).toContain("Pending MCP cleanup");
      expect(output).toContain(config);
      expect(output).toContain("docs");
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      const state = flags.length ? status.materialized : status.worktree;
      expect(state.bundles).toEqual({});
      expect(state.pending_mcp_cleanup).toEqual({
        [BUNDLE]: [
          { tool: "claude-code", path: config, servers: ["docs", "remote"] },
        ],
      });
    });

    it.each([
      "constructor",
      "toString",
      "__proto__",
    ])("reports bundle %s without inherited properties", async (bundleName) => {
      // Given an installed bundle named after an Object.prototype property
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeManifest(homeDir, SOURCE, bundleName, {
        name: bundleName,
        tools: {
          "claude-code": {
            skills: { path: ".claude/skills" },
            mcp: { path: "mcp.json" },
          },
        },
      });
      writeBundleFile(
        homeDir,
        SOURCE,
        bundleName,
        "mcp.json",
        JSON.stringify(MCP_CONFIG),
      );
      writeBundleFile(
        homeDir,
        SOURCE,
        bundleName,
        ".claude/skills/guide/SKILL.md",
        "# guide\n",
      );
      await run(
        ["add", SOURCE, bundleName, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      // When status runs before and after partial and whole removal fail
      const inheritedTargets = [
        Object,
        Object.prototype,
        Object.prototype.toString,
      ];
      const before = inheritedTargets.map((target) =>
        Object.getOwnPropertyDescriptor(target, "claude-code"),
      );
      try {
        const initial = JSON.parse(
          await run(["status", ...flags, "--json"], context),
        );
        const initialState = flags.length
          ? initial.materialized
          : initial.worktree;
        expect(Object.keys(initialState.bundles)).toEqual([bundleName]);
        expect(initialState.pending_mcp_cleanup).toBeUndefined();
        expect(await run(["status", ...flags], context)).toContain(
          "Materialized: yes",
        );
        fs.writeFileSync(path.join(root, config), "{ broken");
        for (const cleanupOnly of [false, true]) {
          await runWithoutConsoleWarnings(() =>
            run(
              [
                "remove",
                bundleName,
                ...flags,
                ...(cleanupOnly ? [] : ["--include", "mcp"]),
                "-y",
              ],
              context,
            ),
          );
          const status = JSON.parse(
            await run(["status", ...flags, "--json"], context),
          );
          const state = flags.length ? status.materialized : status.worktree;
          expect(Object.keys(state.bundles)).toEqual(
            cleanupOnly ? [] : [bundleName],
          );
          expect(state.pending_mcp_cleanup).toEqual({
            [bundleName]: [
              {
                tool: "claude-code",
                path: config,
                servers: ["docs", "remote"],
              },
            ],
          });
          if (!flags.length) expect(state.materialized).toBe(!cleanupOnly);
          const output = await run(["status", ...flags], context);
          expect(output).toContain(
            cleanupOnly ? "Materialized: no" : "Materialized: yes",
          );
          expect(output).toContain(`${bundleName} (claude-code): ${config}`);
          expect(output).toContain("docs, remote");
        }
        // Then no inherited object gains a property
        expect(
          inheritedTargets.map((target) =>
            Object.getOwnPropertyDescriptor(target, "claude-code"),
          ),
        ).toEqual(before);
      } finally {
        for (const [index, target] of inheritedTargets.entries()) {
          const descriptor = before[index];
          if (descriptor)
            Object.defineProperty(target, "claude-code", descriptor);
          else Reflect.deleteProperty(target, "claude-code");
        }
      }
    });

    it("reapplies a reset bundle after its configuration is repaired", async () => {
      // Given a bundle reset while its MCP configuration did not parse
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      fs.writeFileSync(path.join(root, config), "{ broken");
      await runWithoutConsoleWarnings(() =>
        run(["reset", ...flags, "-y"], context),
      );
      expect(pathExists(path.join(root, ".claude/skills/guide/SKILL.md"))).toBe(
        false,
      );
      // And the configuration has since been repaired
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
      );

      // When apply runs
      const output = await run(["apply", ...flags, "-y"], context);
      // Then the bundle is materialized again with no cleanup pending
      expect(output).not.toContain("already materialized");
      expect(pathExists(path.join(root, ".claude/skills/guide/SKILL.md"))).toBe(
        true,
      );
      expect(readMcpServers(path.join(root, config))).toHaveProperty("remote");
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      expect(
        (flags.length ? status.materialized : status.worktree)
          .pending_mcp_cleanup,
      ).toBeUndefined();
    });

    it("retries pending partial cleanup on apply without losing active items", async () => {
      // Given a partial MCP removal that failed on a broken configuration
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      fs.writeFileSync(path.join(root, config), "{ broken");
      await runWithoutConsoleWarnings(() =>
        run(["remove", BUNDLE, ...flags, "--include", "mcp", "-y"], context),
      );
      // And an apply run before the file is repaired
      await run(["apply", ...flags, "-y"], context);
      expect(await run(["status", ...flags], context)).toContain(
        "Materialized: yes",
      );
      // When the file is repaired and apply runs again
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({
          mcpServers: { docs: { command: "docs" }, mine: { command: "mine" } },
        }),
      );

      const output = await run(["apply", ...flags, "-y"], context);
      // Then the cleanup is reported, the skill stays and only the user's server remains
      expect(output).toContain(`Finished pending MCP cleanup for ${BUNDLE}`);
      expect(pathExists(path.join(root, ".claude/skills/guide/SKILL.md"))).toBe(
        true,
      );
      expect(readMcpServers(path.join(root, config))).toEqual({
        mine: { command: "mine" },
      });
      expect(await run(["status", ...flags], context)).not.toContain(
        "Pending MCP cleanup",
      );
    });

    it("retries a failed reset and removes its created configuration", async () => {
      // Given an MCP-only bundle reset while its configuration did not parse
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundle(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      fs.writeFileSync(path.join(root, config), "{ broken");
      await runWithoutConsoleWarnings(() =>
        run(["reset", ...flags, "-y"], context),
      );
      // When the file is repaired and reset runs again
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
      );

      await run(["reset", ...flags, "-y"], context);
      // Then the Skul-created configuration is deleted and nothing is pending
      expect(pathExists(path.join(root, config))).toBe(false);
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      expect(
        (flags.length ? status.materialized : status.worktree)
          .pending_mcp_cleanup,
      ).toBeUndefined();
      if (!flags.length)
        expect(status.worktree.git_exclude_configured).toBe(false);
    });

    it("retains failed ownership for a tool removed from the manifest, then retries on apply", async () => {
      // Given a bundle installed for claude-code MCP and codex skills
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      writeBundleFile(
        homeDir,
        SOURCE,
        BUNDLE,
        ".claude/skills/guide/SKILL.md",
        "---\nname: guide\ndescription: Guide\n---\n# guide\n",
      );
      writeManifest(homeDir, SOURCE, BUNDLE, {
        name: BUNDLE,
        tools: {
          "claude-code": { mcp: { path: "mcp.json" } },
          codex: { skills: { path: ".claude/skills" } },
        },
      });
      await run(["add", SOURCE, BUNDLE, ...flags, "-y"], context);
      // And a broken configuration while claude-code leaves the manifest
      fs.writeFileSync(path.join(root, config), "{ broken");
      writeManifest(homeDir, SOURCE, BUNDLE, {
        name: BUNDLE,
        tools: {
          codex: { skills: { path: ".claude/skills" } },
        },
      });

      // When the bundle is added again
      await run(["add", SOURCE, BUNDLE, ...flags, "-y"], context);
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      const state = flags.length ? status.materialized : status.worktree;
      // Then codex stays active and claude-code cleanup is pending
      expect(Object.keys(state.bundles[BUNDLE].tools)).toEqual(["codex"]);
      expect(state.bundles[BUNDLE].tools.codex.files.length).toBeGreaterThan(0);
      expect(state.pending_mcp_cleanup[BUNDLE]).toEqual([
        { tool: "claude-code", path: config, servers: ["docs", "remote"] },
      ]);
      // When the file is repaired and apply runs
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
      );

      await run(["apply", ...flags, "-y"], context);
      // Then the configuration is removed and nothing is pending
      expect(pathExists(path.join(root, config))).toBe(false);
      expect(await run(["status", ...flags], context)).not.toContain(
        "Pending MCP cleanup",
      );
    });

    it("retains old server names when a failed subtraction is followed by successful materialization", async () => {
      // Given an installed bundle whose next version declares a different server
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundle(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      writeMcpBundle(homeDir, {
        mcpServers: { fresh: { type: "stdio", command: "fresh" } },
      });
      // When re-adding it fails to subtract the old servers once
      const subtract = vi
        .spyOn(mcpConfig, "subtractMcpConfigServers")
        .mockImplementationOnce(() => {
          throw new Error("temporary read failure");
        });
      try {
        await run(
          ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
          context,
        );
      } finally {
        subtract.mockRestore();
      }
      // Then the bundle is installed and its old servers are still pending
      const status = JSON.parse(
        await run(["status", ...flags, "--json"], context),
      );
      const state = flags.length ? status.materialized : status.worktree;
      expect(Object.keys(state.bundles)).toEqual([BUNDLE]);
      expect(state.pending_mcp_cleanup).toEqual({
        [BUNDLE]: [
          { tool: "claude-code", path: config, servers: ["docs", "remote"] },
        ],
      });

      // When apply retries the cleanup
      await run(["apply", ...flags, "-y"], context);
      // Then only the new server remains
      expect(Object.keys(readMcpServers(path.join(root, config)))).toEqual([
        "fresh",
      ]);
      expect(await run(["status", ...flags], context)).not.toContain(
        "Pending MCP cleanup",
      );
    });

    it("leaves an installed bundle untouched by apply while its pending configuration still does not parse", async () => {
      // Given an installed bundle whose cleanup of its previous servers failed
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );
      writeMcpBundle(homeDir, {
        mcpServers: { fresh: { type: "stdio", command: "fresh" } },
      });
      const subtract = vi
        .spyOn(mcpConfig, "subtractMcpConfigServers")
        .mockImplementationOnce(() => {
          throw new Error("temporary read failure");
        });
      try {
        await captureWarnings(() =>
          run(
            ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
            context,
          ),
        );
      } finally {
        subtract.mockRestore();
      }
      // And the configuration has since stopped parsing
      fs.writeFileSync(path.join(root, config), "{ broken");

      // When apply runs before the file is repaired
      const output = await runWithoutConsoleWarnings(() =>
        run(["apply", ...flags, "-y"], context),
      );

      // Then the bundle stays installed and its cleanup stays pending
      expect(output).toContain("already materialized");
      expect(pathExists(path.join(root, ".claude/skills/guide/SKILL.md"))).toBe(
        true,
      );
      expect(fs.readFileSync(path.join(root, config), "utf8")).toBe("{ broken");
      expect(await run(["status", ...flags], context)).toContain(
        "Pending MCP cleanup",
      );
    });

    it("retries pending cleanup when another agent of the bundle is added", async () => {
      // Given a reset bundle whose claude-code MCP cleanup failed
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundle(homeDir);
      writeBundleFile(
        homeDir,
        SOURCE,
        BUNDLE,
        ".claude/skills/guide/SKILL.md",
        "---\nname: guide\ndescription: Guide\n---\n# guide\n",
      );
      writeManifest(homeDir, SOURCE, BUNDLE, {
        name: BUNDLE,
        tools: {
          "claude-code": { mcp: { path: "mcp.json" } },
          codex: { skills: { path: ".claude/skills" } },
        },
      });
      await run(["add", SOURCE, BUNDLE, ...flags, "-y"], context);
      fs.writeFileSync(path.join(root, config), "{ broken");
      await captureWarnings(() => run(["reset", ...flags, "-y"], context));
      // And the configuration has since been repaired
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
      );

      // When only the codex agent is added back
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "codex", "-y"],
        context,
      );

      // Then the pending claude-code cleanup is finished too
      expect(pathExists(path.join(root, config))).toBe(false);
      expect(await run(["status", ...flags], context)).not.toContain(
        "Pending MCP cleanup",
      );
    });

    it("keeps another bundle and user servers when retrying partial cleanup", async () => {
      // Given two bundles sharing a configuration and a failed partial removal
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundleWithSkill(homeDir);
      writeBundleFile(
        homeDir,
        SOURCE,
        "second",
        "mcp.json",
        JSON.stringify({
          mcpServers: { second: { type: "stdio", command: "second" } },
        }),
      );
      for (const bundle of [BUNDLE, "second"])
        await run(
          ["add", SOURCE, bundle, ...flags, "--agent", "claude-code", "-y"],
          context,
        );
      fs.writeFileSync(path.join(root, config), "{ broken");
      await runWithoutConsoleWarnings(() =>
        run(["remove", BUNDLE, ...flags, "--include", "mcp", "-y"], context),
      );
      // And the file has been repaired with a user server added
      fs.writeFileSync(
        path.join(root, config),
        JSON.stringify({
          mcpServers: {
            docs: { command: "docs" },
            remote: { command: "remote" },
            second: { command: "second" },
            mine: { command: "mine" },
          },
        }),
      );

      // When apply retries the cleanup
      await run(["apply", ...flags, "-y"], context);
      // Then the other bundle's and the user's servers remain
      expect(readMcpServers(path.join(root, config))).toEqual({
        second: { command: "second" },
        mine: { command: "mine" },
      });
    });

    it("keeps an ordinary MCP-only install into an existing file materialized", async () => {
      // Given an MCP-only bundle installed into an existing configuration
      const homeDir = createHomeDir();
      const cwd = createRepository();
      const root = flags.length ? homeDir : cwd;
      const context = { homeDir, cwd, prompts: createPromptClientStub() };
      writeMcpBundle(homeDir);
      fs.writeFileSync(path.join(root, config), "{}");
      await run(
        ["add", SOURCE, BUNDLE, ...flags, "--agent", "claude-code", "-y"],
        context,
      );

      // When status and apply run
      const status = await run(["status", ...flags], context);
      // Then the bundle is materialized with nothing pending
      expect(status).toContain("Materialized: yes");
      expect(status).not.toContain("Pending MCP cleanup");
      expect(await run(["apply", ...flags, "-y"], context)).toContain(
        "already materialized",
      );
    });
  });

  it("keeps tracked instruction overlays active while their MCP cleanup is pending", async () => {
    // Given a bundle overlaying a tracked CLAUDE.md and owning MCP servers
    const homeDir = createHomeDir();
    const cwd = createRepository();
    const context = { homeDir, cwd, prompts: createPromptClientStub() };
    writeManifest(homeDir, SOURCE, BUNDLE, {
      name: BUNDLE,
      tools: {
        "claude-code": {
          root_instruction: { path: "CLAUDE.md" },
          mcp: { path: "mcp.json" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      SOURCE,
      BUNDLE,
      "CLAUDE.md",
      "# Bundle instructions\n",
    );
    writeMcpBundle(homeDir);
    fs.writeFileSync(path.join(cwd, "CLAUDE.md"), "# Project instructions\n");
    runGit(cwd, ["add", "CLAUDE.md"]);
    runGit(cwd, ["commit", "-m", "track instructions"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], context);
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When its MCP item is removed while the configuration does not parse
    await runWithoutConsoleWarnings(() =>
      run(["remove", BUNDLE, "--include", "mcp", "-y"], context),
    );
    // Then the overlay stays active and the cleanup is pending
    const status = JSON.parse(await run(["status", "--json"], context));
    expect(status.worktree.materialized).toBe(true);
    expect(status.worktree.bundles[BUNDLE].tools["claude-code"].files).toEqual(
      [],
    );
    expect(status.worktree.pending_mcp_cleanup[BUNDLE]).toEqual([
      { tool: "claude-code", path: ".mcp.json", servers: ["docs", "remote"] },
    ]);
    expect(fs.readFileSync(path.join(cwd, "CLAUDE.md"), "utf8")).toContain(
      "Bundle instructions",
    );
  });

  it("finishes removing a bundle whose shared configuration no longer parses", async () => {
    // Given a bundle whose configuration file the user has since broken
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When the bundle is removed
    const output = await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then removal finishes, the file is left alone, and the servers are named
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      "{ broken",
    );
    expect(output).toContain(".mcp.json");
    expect(output).toContain("docs");

    // And the failed MCP ownership remains retryable after the warning
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(
      registry.worktrees[Object.keys(registry.worktrees)[0]!]
        ?.materialized_state.bundles[BUNDLE],
    ).toBeDefined();

    // When the user repairs the configuration and retries removal
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      JSON.stringify({ mcpServers: { docs: { command: "docs" } } }),
    );
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the repaired, originally-created file is deleted
    expect(pathExists(path.join(cwd, ".mcp.json"))).toBe(false);
  });

  it("returns recovery warnings in JSON when removing a broken shared configuration", async () => {
    // Given a bundle whose shared MCP configuration has become invalid
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When the bundle is removed with machine-readable output
    const output = await runWithoutConsoleWarnings(() =>
      run(["remove", BUNDLE, "-y", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then the warning travels with the successful command result
    expect(JSON.parse(output)).toMatchObject({
      output: "Removed mcp-bundle",
      warnings: [expect.stringContaining("Remove these MCP servers by hand")],
    });
  });

  it("returns recovery warnings in JSON when removing the MCP item from a broken shared configuration", async () => {
    // Given a bundle whose MCP configuration and skill are both materialized
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundleWithSkill(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When only the MCP item is removed with machine-readable output
    const output = await runWithoutConsoleWarnings(() =>
      run(["remove", BUNDLE, "--include", "mcp", "-y", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then the partial removal succeeds and includes the recovery warning
    expect(JSON.parse(output)).toMatchObject({
      output: "Removed mcp from mcp-bundle",
      warnings: [expect.stringContaining("Remove these MCP servers by hand")],
    });
  });

  it("returns recovery warnings in JSON when resetting a broken shared configuration", async () => {
    // Given a materialized bundle whose shared MCP configuration has become invalid
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });
    fs.writeFileSync(path.join(cwd, ".mcp.json"), "{ broken");

    // When all materialized bundles are reset with machine-readable output
    const output = await runWithoutConsoleWarnings(() =>
      run(["reset", "-y", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then reset succeeds and includes the recovery warning
    expect(JSON.parse(output)).toMatchObject({
      output: "Reset Skul-managed files from the current worktree",
      warnings: [expect.stringContaining("Remove these MCP servers by hand")],
    });
  });

  it.each([
    {
      name: "removing one global bundle",
      argv: ["remove", "--global", BUNDLE, "-y", "--json"],
      output: "Removed global mcp-bundle",
    },
    {
      name: "removing all global bundles",
      argv: ["remove", "--global", "--all", "-y", "--json"],
      output: "Removed global mcp-bundle",
    },
    {
      name: "resetting globally",
      argv: ["reset", "--global", "-y", "--json"],
      output: "Reset globally managed Skul files",
    },
  ])("returns recovery warnings in JSON when $name with a broken shared configuration", async ({
    argv,
    output: expectedOutput,
  }) => {
    // Given a globally materialized bundle whose shared configuration is invalid
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );
    fs.writeFileSync(path.join(homeDir, ".claude.json"), "{ broken");

    // When the global mutation runs with machine-readable output
    const output = await runWithoutConsoleWarnings(() =>
      run([...argv], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then the command succeeds with the warning attached to its result
    expect(JSON.parse(output)).toMatchObject({
      output: expectedOutput,
      warnings: [expect.stringContaining("Remove these MCP servers by hand")],
    });
  });

  it("returns recovery warnings in JSON when removing the global MCP item from a broken shared configuration", async () => {
    // Given a globally materialized bundle whose MCP configuration and skill are both active
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundleWithSkill(homeDir);
    await run(
      ["add", SOURCE, BUNDLE, "--global", "--agent", "claude-code", "-y"],
      {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      },
    );
    fs.writeFileSync(path.join(homeDir, ".claude.json"), "{ broken");

    // When only the MCP item is removed with machine-readable output
    const output = await runWithoutConsoleWarnings(() =>
      run(["remove", "--global", BUNDLE, "--include", "mcp", "-y", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    );

    // Then the partial global removal succeeds and includes the warning
    expect(JSON.parse(output)).toMatchObject({
      output: "Removed mcp from global mcp-bundle",
      warnings: [expect.stringContaining("Remove these MCP servers by hand")],
    });
  });

  it("refuses a configuration whose server key is not an object", async () => {
    // Given a configuration whose servers key holds a string
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(path.join(cwd, ".mcp.json"), '{"mcpServers": "oops"}\n');

    // When a bundle is added / Then Skul refuses rather than overwriting it
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(/"mcpServers" in \.mcp\.json must be an object/);
    expect(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")).toBe(
      '{"mcpServers": "oops"}\n',
    );
  });

  it("refuses to write through a symlinked configuration path", async () => {
    // Given an MCP configuration path that is a symlink out of the worktree
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    const outside = path.join(homeDir, "outside-mcp.json");
    fs.writeFileSync(outside, "{}\n");
    fs.symlinkSync(outside, path.join(cwd, ".mcp.json"));

    // When a bundle is added / Then the write is refused
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(/must not be a symlink: \.mcp\.json/);
    expect(fs.readFileSync(outside, "utf8")).toBe("{}\n");
  });

  it("installs a server whose name is also an Object prototype member", async () => {
    // Given a bundle declaring a server called "constructor"
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { constructor: { type: "stdio", command: "ctor" } },
    });

    // When the bundle is added
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the inherited property is not mistaken for the user's own server
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      constructor: { type: "stdio", command: "ctor" },
    });
  });

  it("refuses a tracked configuration that has no committed content", async () => {
    // Given an MCP configuration staged but never committed
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      '{"mcpServers":{"mine":{"command":"m"}}}\n',
    );
    runGit(cwd, ["add", ".mcp.json"]);

    // When a bundle is added / Then Skul stops instead of dirtying the index
    await expect(
      run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ).rejects.toThrowError(
      /Cannot create tracked shadow for \.mcp\.json because the target does not have HEAD content/,
    );
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("A  .mcp.json");
  });

  it("replays its own servers onto a base that already commits them", async () => {
    // Given a repository that commits the very servers the bundle declares
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir, {
      mcpServers: { docs: { type: "stdio", command: "docs-server" } },
    });
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { docs: { type: "stdio", command: "committed" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "commit mcp config"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When the shadow is refreshed against that same committed base
    await run(["shadow", "--refresh"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the bundle's own server wins, without reading as someone else's
    expect(readMcpServers(path.join(cwd, ".mcp.json"))).toEqual({
      docs: { type: "stdio", command: "docs-server" },
    });
    expect(runGit(cwd, ["status", "--porcelain"]).trim()).toBe("");
  });

  it("reports a shadowed MCP configuration as active in status", async () => {
    // Given a committed MCP configuration shadowed by a bundle
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    runGit(cwd, ["add", ".mcp.json"]);
    runGit(cwd, ["commit", "-m", "add mcp config"]);
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // When status is read as JSON
    const status = JSON.parse(
      await run(["status", "--json"], {
        homeDir,
        cwd,
        prompts: createPromptClientStub(),
      }),
    ) as {
      worktree: {
        shadowed_files: Record<
          string,
          { overlays: Array<{ active: boolean; overlay_fresh: boolean }> }
        >;
      };
    };

    // Then the merge shadow reads as live, not as a missing text overlay
    expect(status.worktree.shadowed_files[".mcp.json"]?.overlays).toEqual([
      expect.objectContaining({ active: true, overlay_fresh: true }),
    ]);
  });

  it("excludes a pre-existing configuration only while its servers are merged in", async () => {
    // Given a project that already owns its MCP configuration file
    const homeDir = createHomeDir();
    const cwd = createRepository();
    writeMcpBundle(homeDir);
    fs.writeFileSync(
      path.join(cwd, ".mcp.json"),
      `${JSON.stringify({ mcpServers: { mine: { command: "m" } } }, null, 2)}\n`,
    );
    const readExcludeLines = () =>
      fs
        .readFileSync(path.join(cwd, ".git", "info", "exclude"), "utf8")
        .split("\n");

    // When a bundle merges into it
    await run(["add", SOURCE, BUNDLE, "--agent", "claude-code", "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the file is hidden, because it now carries machine-specific paths
    expect(readExcludeLines()).toContain(".mcp.json");

    // When the bundle is removed
    await run(["remove", BUNDLE, "-y"], {
      homeDir,
      cwd,
      prompts: createPromptClientStub(),
    });

    // Then the user's own file is visible again, with their server intact
    expect(readExcludeLines()).not.toContain(".mcp.json");
    expect(
      JSON.parse(fs.readFileSync(path.join(cwd, ".mcp.json"), "utf8")),
    ).toEqual({ mcpServers: { mine: { command: "m" } } });
  });
});
