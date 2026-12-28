import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { BundleManifest } from "./bundle-manifest";
import {
  materializeBundle,
  previewMaterializeBundleWriteTargets,
} from "./bundle-materialization";
import {
  PROJECT_TOOL_MATERIALIZATION_LAYOUT,
  type ToolName,
} from "./tool-mapping";
import {
  formatExpectedRootInstructionDocument,
  formatRootInstructionBundleBlock,
} from "./utils/testing";

const tempDirs: string[] = [];
// Each tuple: [toolName, nativeTargetPath]
// nativeTargetPath is BOTH the expected destination root AND the manifest source path
// so that materializeBundle copies verbatim (native dotdir pass-through).
const skillCases: Array<[ToolName, string]> = [
  ["claude-code", ".claude/skills"],
  ["cursor", ".cursor/skills"],
  ["opencode", ".opencode/skills"],
  ["codex", ".agents/skills"],
  ["antigravity", ".agents/skills"],
  ["grok", ".grok/skills"],
  ["qwen", ".qwen/skills"],
  ["cline", ".cline/skills"],
  ["kimi", ".kimi-code/skills"],
  ["zcode", ".zcode/skills"],
];
const commandCases: Array<[ToolName, string]> = [
  ["claude-code", ".claude/commands"],
  ["cursor", ".cursor/commands"],
  ["opencode", ".opencode/commands"],
  ["qwen", ".qwen/commands"],
  ["zcode", ".zcode/commands"],
];
const agentCases: Array<[ToolName, string]> = [
  ["claude-code", ".claude/agents"],
  ["cursor", ".cursor/agents"],
  ["opencode", ".opencode/agents"],
  ["codex", ".codex/agents"],
  ["antigravity", ".agents/agents"],
  ["grok", ".grok/agents"],
  ["qwen", ".qwen/agents"],
  ["kimi", ".kimi-code/agents"],
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("materializeBundle", () => {
  it.each(
    skillCases,
  )("materializes skills for %s into %s", async (tool, nativePath) => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    // Bundle files live under the tool's native dotdir path so materializeBundle
    // copies them verbatim (native pass-through, no canonical transforms).
    writeFile(
      path.join(bundleDir, nativePath, "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, nativePath, "react", "assets", "context.md"),
      "context\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          [tool]: { skills: { path: nativePath } },
        } as BundleManifest["tools"],
      },
    });

    // Then
    expect(result.byTool[tool]!.files).toEqual([
      `${nativePath}/react/SKILL.md`,
      `${nativePath}/react/assets/context.md`,
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, nativePath, "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, nativePath, "react", "assets", "context.md"),
        "utf8",
      ),
    ).toBe("context\n");
  });

  it("keeps an executable bundle script executable where it lands", async () => {
    // Given a skill shipping an executable helper script
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    const scriptPath = path.join(
      bundleDir,
      ".claude",
      "skills",
      "react",
      "scripts",
      "build.sh",
    );
    writeFile(scriptPath, "#!/bin/sh\necho build\n");
    fs.chmodSync(scriptPath, 0o755);

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
    });

    // Then
    expect(
      fs.statSync(
        path.join(
          repoRoot,
          ".claude",
          "skills",
          "react",
          "scripts",
          "build.sh",
        ),
      ).mode & 0o777,
    ).toBe(0o755);
  });

  it("makes a script executable when it overwrites a non-executable copy", async () => {
    // Given a repository holding an earlier, non-executable copy of a script the
    // bundle now ships executable
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    const scriptPath = path.join(
      bundleDir,
      ".claude",
      "skills",
      "react",
      "scripts",
      "build.sh",
    );
    writeFile(scriptPath, "#!/bin/sh\necho build\n");
    fs.chmodSync(scriptPath, 0o755);
    const existingScriptPath = path.join(
      repoRoot,
      ".claude",
      "skills",
      "react",
      "scripts",
      "build.sh",
    );
    writeFile(existingScriptPath, "#!/bin/sh\necho stale\n");
    fs.chmodSync(existingScriptPath, 0o644);

    // When the user confirms the overwrite
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      resolveFileConflict: async () => ({ action: "overwrite" }),
    });

    // Then the bundle's permissions replace the stale ones
    expect(fs.statSync(existingScriptPath).mode & 0o777).toBe(0o755);
    expect(fs.readFileSync(existingScriptPath, "utf8")).toBe(
      "#!/bin/sh\necho build\n",
    );
  });

  it("separates a shared MCP configuration from the files it solely owns", async () => {
    // Given a bundle shipping both a skill and an MCP server declaration
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-server" } },
      }),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": {
            skills: { path: ".claude/skills" },
            mcp: { path: "mcp.json" },
          },
        },
      },
    });

    // Then both files are managed, but only the configuration another bundle
    // could also write into is reported as shared
    expect(result.byTool["claude-code"]!.files).toContain(".mcp.json");
    expect(result.byTool["claude-code"]!.files).toContain(
      ".claude/skills/react/SKILL.md",
    );
    expect(result.byTool["claude-code"]!.sharedFiles).toEqual([".mcp.json"]);
    expect(result.createdMcpFiles).toEqual([".mcp.json"]);
    expect(result.createdMcpDirectories).toEqual([]);
  });

  it("keeps the original displaced server when re-materializing an override in place", async () => {
    // Given a bundle overriding a user's Codex server
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".codex", "config.toml"),
      '[mcp_servers.docs]\ncommand = "user-own"\n',
    );
    writeFile(
      path.join(bundleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-v1" } },
      }),
    );
    const manifest = {
      tools: {
        codex: { mcp: { path: "mcp.json" } },
      },
    };
    const first = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest,
      resolveMcpServerConflict: async () => ({ action: "use-bundle" }),
    });

    // When the bundle updates while the file still holds its prior table
    writeFile(
      path.join(bundleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-v2" } },
      }),
    );
    const second = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest,
      existingMcpServers: first.byTool.codex!.mcpServers,
      existingMcpDisplacedServers: first.byTool.codex!.mcpDisplacedServers,
    });

    // Then the displaced backup still holds the user's original server
    expect(
      second.byTool.codex!.mcpDisplacedServers[".codex/config.toml"].docs,
    ).toEqual({
      format: "toml",
      content: '[mcp_servers.docs]\ncommand = "user-own"',
    });
  });

  it.each([
    ".claude/skills",
    "skills",
  ])("replaces a linked skill from %s without modifying its target", async (sourceRoot) => {
    // Given a skill with multiple files and an app-owned destination link
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const external = createTempDir("skul-app-");
    writeFile(path.join(external, "SKILL.md"), "app original");
    writeFile(
      path.join(bundleDir, sourceRoot, "react", "SKILL.md"),
      "---\ndescription: Bundled skill\n---\n# bundled skill\n",
    );
    writeFile(
      path.join(bundleDir, sourceRoot, "react", "scripts", "run.sh"),
      "echo bundled",
    );
    const link = path.join(repoRoot, ".claude/skills/react");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(external, link);
    const resolveSymlinkConflict = vi.fn(async () => ({
      action: "replace" as const,
    }));

    // When the user chooses Skul ownership
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: sourceRoot } } } },
      resolveSymlinkConflict,
    });

    // Then the link becomes an owned directory and the app remains untouched
    expect(resolveSymlinkConflict).toHaveBeenCalledExactlyOnceWith(
      ".claude/skills/react",
      external,
    );
    expect(fs.lstatSync(link).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(link, "SKILL.md"), "utf8")).toContain(
      "# bundled skill",
    );
    expect(fs.readFileSync(path.join(link, "scripts/run.sh"), "utf8")).toBe(
      "echo bundled",
    );
    expect(fs.readFileSync(path.join(external, "SKILL.md"), "utf8")).toBe(
      "app original",
    );
    expect(fs.readdirSync(external)).toEqual(["SKILL.md"]);
    expect(result.byTool["claude-code"]?.directories).toContain(
      ".claude/skills/react/scripts",
    );
    expect(result.byTool["claude-code"]?.directories).toContain(
      ".claude/skills/react",
    );
  });

  it("keeps dangling skill links when skipped and installs other skills", async () => {
    // Given a dangling link and two bundled skills
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills/react/SKILL.md"),
      "---\ndescription: React skill\n---\n# react\n",
    );
    writeFile(
      path.join(bundleDir, "skills/other/SKILL.md"),
      "---\ndescription: Other skill\n---\n# other\n",
    );
    const link = path.join(repoRoot, ".claude/skills/react");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync("/missing/skul-app-skill", link);

    // When the linked skill is skipped
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
      resolveSymlinkConflict: async () => ({ action: "skip" }),
    });

    // Then only the other skill is installed and owned
    expect(fs.readlinkSync(link)).toBe("/missing/skul-app-skill");
    expect(result.byTool["claude-code"]?.files).toEqual([
      ".claude/skills/other/SKILL.md",
    ]);
    expect(result.byTool["claude-code"]?.directories).not.toContain(
      ".claude/skills/react",
    );
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude/skills/other/SKILL.md"),
        "utf8",
      ),
    ).toContain("# other");
  });

  it("preserves approved links if a later symlink conflict is cancelled", async () => {
    // Given two app-owned links and an ordinary skill planned before them
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const external = createTempDir("skul-app-");
    for (const name of ["a-normal", "b-linked", "c-linked"]) {
      writeFile(
        path.join(bundleDir, "skills", name, "SKILL.md"),
        "---\ndescription: Test skill\n---\n# skill\n",
      );
    }
    fs.mkdirSync(path.join(repoRoot, ".claude/skills"), { recursive: true });
    for (const name of ["b-linked", "c-linked"]) {
      fs.symlinkSync(external, path.join(repoRoot, ".claude/skills", name));
    }
    const resolveSymlinkConflict = vi
      .fn()
      .mockResolvedValueOnce({ action: "replace" })
      .mockRejectedValueOnce(new Error("cancelled"));

    // When the second conflict is cancelled
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
        resolveSymlinkConflict,
      }),
    ).rejects.toThrow("cancelled");

    // Then no planned write or link replacement has happened
    expect(fs.existsSync(path.join(repoRoot, ".claude/skills/a-normal"))).toBe(
      false,
    );
    expect(
      fs
        .lstatSync(path.join(repoRoot, ".claude/skills/b-linked"))
        .isSymbolicLink(),
    ).toBe(true);
    expect(
      fs
        .lstatSync(path.join(repoRoot, ".claude/skills/c-linked"))
        .isSymbolicLink(),
    ).toBe(true);
    expect(fs.readdirSync(external)).toEqual([]);
  });

  it("tracks created nested directories for deterministic cleanup", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    writeFile(path.join(repoRoot, ".claude", "skills", ".keep"), "");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(
        bundleDir,
        ".claude",
        "skills",
        "react",
        "assets",
        "context.md",
      ),
      "context\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
    });

    // Then
    expect(result.byTool["claude-code"]!.directories).toEqual([
      ".claude/skills/react/assets",
      ".claude/skills/react",
    ]);
  });

  it.each(
    commandCases,
  )("materializes commands for %s into %s", async (tool, nativePath) => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    writeFile(path.join(bundleDir, nativePath, "review.md"), "# review\n");

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          [tool]: { commands: { path: nativePath } },
        } as BundleManifest["tools"],
      },
    });

    // Then
    expect(result.byTool[tool]!.files).toEqual([`${nativePath}/review.md`]);
    expect(
      fs.readFileSync(path.join(repoRoot, nativePath, "review.md"), "utf8"),
    ).toBe("# review\n");
  });

  it.each(
    agentCases,
  )("materializes agents for %s into %s", async (tool, nativePath) => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    writeFile(path.join(bundleDir, nativePath, "reviewer.md"), "# reviewer\n");

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          [tool]: { agents: { path: nativePath } },
        } as BundleManifest["tools"],
      },
    });

    // Then
    expect(result.byTool[tool]!.files).toEqual([`${nativePath}/reviewer.md`]);
    expect(
      fs.readFileSync(path.join(repoRoot, nativePath, "reviewer.md"), "utf8"),
    ).toBe("# reviewer\n");
  });

  it("copies a nested Antigravity custom agent directory", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const source =
      "---\nname: reviewer\ndescription: Review code\n---\nReview.\n";
    writeFile(
      path.join(bundleDir, ".agents", "agents", "reviewer", "agent.md"),
      source,
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          antigravity: { agents: { path: ".agents/agents" } },
        },
      },
    });

    // Then
    expect(result.byTool.antigravity!.files).toEqual([
      ".agents/agents/reviewer/agent.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "agents", "reviewer", "agent.md"),
        "utf8",
      ),
    ).toBe(source);
  });

  it("translates a canonical agent into the Antigravity CLI agent directory", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "agents", "reviewer.md"),
      "---\nname: reviewer\ndescription: Review code\n---\nReview.\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { antigravity: { agents: { path: "agents" } } } },
    });

    // Then
    expect(result.byTool.antigravity!.files).toEqual([
      ".agents/agents/reviewer/agent.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "agents", "reviewer", "agent.md"),
        "utf8",
      ),
    ).toContain("Review.");
  });

  it("uses the canonical skill directory name when Antigravity omits name metadata", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "reviewer", "SKILL.md"),
      "---\ndescription: Review code\n---\nReview.\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { antigravity: { skills: { path: "skills" } } } },
    });

    // Then
    expect(result.byTool.antigravity!.files).toEqual([
      ".agents/skills/reviewer/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "reviewer", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: reviewer");
  });

  it("overwrites the existing file when the user confirms", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      "user file\n",
    );
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      resolveFileConflict: async () => ({ action: "overwrite" }),
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
  });

  it("appends codex root instructions onto an existing AGENTS.md file", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    writeFile(path.join(repoRoot, "AGENTS.md"), "user file\n");
    writeFile(path.join(bundleDir, "CLAUDE.md"), "bundle root instruction\n");

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { codex: { root_instruction: { path: "CLAUDE.md" } } },
      },
    });

    // Then
    expect(result.byTool.codex!.files).toEqual(["AGENTS.md"]);
    expect(fs.readFileSync(path.join(repoRoot, "AGENTS.md"), "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        "user file\n",
        formatRootInstructionBundleBlock("bundle", "bundle root instruction\n"),
      ),
    );
  });

  it("appends claude-code root instructions onto an existing CLAUDE.md file", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");

    writeFile(path.join(repoRoot, "CLAUDE.md"), "user file\n");
    writeFile(path.join(bundleDir, "AGENTS.md"), "bundle root instruction\n");

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { root_instruction: { path: "AGENTS.md" } } },
      },
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual(["CLAUDE.md"]);
    expect(fs.readFileSync(path.join(repoRoot, "CLAUDE.md"), "utf8")).toBe(
      formatExpectedRootInstructionDocument(
        "user file\n",
        formatRootInstructionBundleBlock("bundle", "bundle root instruction\n"),
      ),
    );
  });

  it.each([
    [
      "missing source directory for a declared target",
      (repoRoot: string, bundleDir: string) =>
        materializeBundle({
          repoRoot,
          bundleDir,
          manifest: {
            tools: { "claude-code": { skills: { path: ".claude/skills" } } },
          },
        }),
      /bundle target path does not exist/i,
    ],
    [
      "declared target path that is a file instead of a directory",
      (repoRoot: string, bundleDir: string) => {
        writeFile(
          path.join(bundleDir, ".claude", "skills"),
          "not a directory\n",
        );

        return materializeBundle({
          repoRoot,
          bundleDir,
          manifest: {
            tools: { "claude-code": { skills: { path: ".claude/skills" } } },
          },
        });
      },
      /bundle target path must be a directory/i,
    ],
  ])("rejects %s", async (_label, action, expectedMessage) => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const materialize = action(repoRoot, bundleDir);

    // When / Then
    await expect(materialize).rejects.toThrowError(expectedMessage);
  });

  it("passes the relative conflict path to the callback", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      "user file\n",
    );
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    let capturedConflictPath: string | undefined;

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      resolveFileConflict: async (conflictPath) => {
        capturedConflictPath = conflictPath;
        return { action: "overwrite" };
      },
    });

    // Then
    expect(capturedConflictPath).toBe("react");
  });

  it.each([
    [
      "insane-search",
      "insane-search",
      "---\nname: insane-search\ndescription: Search fast\n---\nSearch fast.\n",
    ],
    [
      "ghosts-reframe",
      "reframe",
      "---\nname: ghosts:reframe\ndescription: Reframe\n---\nReframe.\n",
    ],
  ])("asks once for a conflicting %s skill directory with nested files", async (directoryName, bundleFolder, skillContent) => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".agents", "skills", directoryName, "SKILL.md"),
      "user skill\n",
    );
    writeFile(
      path.join(
        repoRoot,
        ".agents",
        "skills",
        directoryName,
        "references",
        "jina.md",
      ),
      "user ref\n",
    );
    writeFile(
      path.join(bundleDir, "skills", bundleFolder, "SKILL.md"),
      skillContent,
    );
    writeFile(
      path.join(bundleDir, "skills", bundleFolder, "references", "jina.md"),
      "# jina\n",
    );
    const resolveFileConflict = vi
      .fn()
      .mockResolvedValue({ action: "overwrite" });

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { codex: { skills: { path: "skills" } } },
      },
      resolveFileConflict,
    });

    // Then
    expect(resolveFileConflict).toHaveBeenCalledTimes(1);
    expect(resolveFileConflict).toHaveBeenCalledWith(directoryName);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", directoryName, "SKILL.md"),
        "utf8",
      ),
    ).toBe(skillContent);
    expect(
      fs.readFileSync(
        path.join(
          repoRoot,
          ".agents",
          "skills",
          directoryName,
          "references",
          "jina.md",
        ),
        "utf8",
      ),
    ).toBe("# jina\n");
  });

  it.each([
    ["an invalid character", ".agents/skills/bad:name/SKILL.md"],
    [
      "a device name with a space before the extension",
      ".agents/skills/react/NUL .txt",
    ],
    ["a device filename", ".agents/skills/react/con.txt"],
    ["a POSIX absolute path", "/escape/AGENTS.md"],
    ["a Windows absolute path", "C:/escape/AGENTS.md"],
    ["a parent traversal", "../escape/AGENTS.md"],
    ["a dot segment", "skills/./escape.md"],
    ["an empty segment", "skills//escape.md"],
    ["a backslash segment", "skills\\escape.md"],
    ["a trailing space segment", "skills/.. /escape.md"],
    ["a trailing dots segment", "skills/.. ./escape.md"],
  ])("rejects %s in preview and materialization", async (_label, badPath) => {
    // Given a layout that remaps translated output outside the repo
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      "---\nname: react\ndescription: React\n---\n",
    );
    const manifest: BundleManifest = {
      tools: { codex: { skills: { path: "skills" } } },
    };
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      remapRepoRelPath: () => badPath,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Refusing to write outside the repository/);
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
  });

  it.each([
    ["case-only", "a:b", "a-B", /Conflict detected: \.agents\/skills\/a-B/],
    ["exact-path", "a:b", "a-b", /Conflict detected: \.agents\/skills\/a-b/],
  ])("rejects skill outputs with %s collisions", async (_label, firstName, secondName, errorPattern) => {
    // Given two skills whose names sanitize to colliding paths
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "one", "SKILL.md"),
      `---\nname: '${firstName}'\ndescription: First\n---\n`,
    );
    writeFile(
      path.join(bundleDir, "skills", "two", "SKILL.md"),
      `---\nname: '${secondName}'\ndescription: Second\n---\n`,
    );
    const manifest: BundleManifest = {
      tools: { codex: { skills: { path: "skills" } } },
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
      }),
    ).toThrow(errorPattern);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest }),
    ).rejects.toThrow(errorPattern);
    expect(fs.existsSync(path.join(repoRoot, ".agents"))).toBe(false);
  });

  it("rejects a manual-only skill and command sharing one OpenCode path", async () => {
    // Given an OpenCode skill and command that emit the same command file
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "reframe", "SKILL.md"),
      "---\nname: reframe\ndescription: Reframe\ndisable-model-invocation: true\n---\nReframe.\n",
    );
    writeFile(
      path.join(bundleDir, "commands", "reframe.md"),
      "---\ndescription: Run\n---\nRun.\n",
    );
    const manifest: BundleManifest = {
      tools: {
        opencode: {
          skills: { path: "skills" },
          commands: { path: "commands" },
        },
      },
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({ repoRoot, bundleDir, manifest }),
    ).toThrow(/Conflict detected: \.opencode\/commands\/reframe\.md/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest }),
    ).rejects.toThrow(/Conflict detected: \.opencode\/commands\/reframe\.md/);
    expect(fs.existsSync(path.join(repoRoot, ".opencode"))).toBe(false);
  });

  it("rejects a remapped root instruction outside its declared target", async () => {
    // Given a layout remapping codex AGENTS.md into docs/
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(path.join(bundleDir, "AGENTS.md"), "# agent\n");
    const manifest: BundleManifest = {
      tools: { codex: { root_instruction: { path: "AGENTS.md" } } },
    };
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      remapRepoRelPath: (_toolName: string, repoRelPath: string) =>
        `docs/${repoRelPath}`,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Cannot write root instruction outside AGENTS\.md/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Cannot write root instruction outside AGENTS\.md/);
    expect(fs.existsSync(path.join(repoRoot, "docs"))).toBe(false);
  });

  it("rejects case-variant sibling skill directories", async () => {
    // Given a local skill foo and a referenced skill Foo
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(path.join(bundleDir, ".claude", "skills", "foo", "a.txt"), "a\n");
    writeFile(path.join(externalSkillDir, "b.txt"), "b\n");
    const manifest: BundleManifest = {
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    };
    const resolvedBundleItemRefs = new Map([
      ["skills/Foo", { path: externalSkillDir }],
    ]);

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        resolvedBundleItemRefs,
      }),
    ).toThrow(/Case-insensitive path conflict detected/);
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest,
        resolvedBundleItemRefs,
      }),
    ).rejects.toThrow(/Case-insensitive path conflict detected/);
    expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
  });

  it("ignores an invalid unused command root for a normal skill", async () => {
    // Given a layout whose skills root is valid but commands root is outside
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      "---\nname: react\ndescription: React\n---\n",
    );
    const manifest: BundleManifest = {
      tools: { codex: { skills: { path: "skills" } } },
    };
    const roots = new Map<string, string>([
      ["skills", path.join(repoRoot, ".agents", "skills")],
      ["commands", path.join(repoRoot, "..", "outside-commands")],
    ]);
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      resolveToolTargetPath: (
        _toolName: string,
        targetName: Parameters<
          typeof PROJECT_TOOL_MATERIALIZATION_LAYOUT.resolveToolTargetPath
        >[1],
      ) => roots.get(targetName) as string,
    };

    // When / Then both preview and materialization succeed
    expect(
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toEqual([".agents/skills/react/SKILL.md"]);
    await materializeBundle({ repoRoot, bundleDir, manifest, pathLayout });
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toContain("name: react");
  });

  it.each([
    "docs/SKILL.md",
    ".claude/commands/react.md",
  ])("rejects a normal skill remapped to %s", async (destination) => {
    // Given a layout remapping the canonical skill into another directory
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      "---\nname: react\ndescription: React\n---\n",
    );
    const manifest: BundleManifest = {
      tools: { "claude-code": { skills: { path: "skills" } } },
    };
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      remapRepoRelPath: () => destination,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Cannot resolve a claude-code target directory/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Cannot resolve a claude-code target directory/);
    expect(fs.existsSync(path.join(repoRoot, destination))).toBe(false);
  });

  it("rejects an MCP layout resolving outside the repository", async () => {
    // Given a layout that places MCP configuration above the repository
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-server" } },
      }),
    );
    const manifest: BundleManifest = {
      tools: { "claude-code": { mcp: { path: "mcp.json" } } },
    };
    const outsidePath = path.join(
      repoRoot,
      "..",
      `${path.basename(repoRoot)}-outside.json`,
    );
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      resolveToolTargetPath: (
        _toolName: string,
        _targetName: Parameters<
          typeof PROJECT_TOOL_MATERIALIZATION_LAYOUT.resolveToolTargetPath
        >[1],
        _rootDir: string,
      ) => outsidePath,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Refusing to write outside the repository/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
    expect(fs.existsSync(outsidePath)).toBe(false);
  });

  it("rejects a native layout resolving outside the repository", async () => {
    // Given a layout that places native skills above the repository
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    const manifest: BundleManifest = {
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    };
    const outsidePath = path.join(
      repoRoot,
      "..",
      `${path.basename(repoRoot)}-outside-skills`,
    );
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      resolveToolTargetPath: (
        _toolName: string,
        _targetName: Parameters<
          typeof PROJECT_TOOL_MATERIALIZATION_LAYOUT.resolveToolTargetPath
        >[1],
        _rootDir: string,
      ) => outsidePath,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Refusing to write outside the repository/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
    expect(fs.existsSync(outsidePath)).toBe(false);
  });

  it("rejects a canonical layout resolving outside the repository", async () => {
    // Given a layout that places canonical skills above the repository
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      "---\nname: react\ndescription: React\n---\n",
    );
    const manifest: BundleManifest = {
      tools: { codex: { skills: { path: "skills" } } },
    };
    const outsidePath = path.join(
      repoRoot,
      "..",
      `${path.basename(repoRoot)}-outside-skills`,
    );
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      resolveToolTargetPath: (
        _toolName: string,
        _targetName: Parameters<
          typeof PROJECT_TOOL_MATERIALIZATION_LAYOUT.resolveToolTargetPath
        >[1],
        _rootDir: string,
      ) => outsidePath,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Refusing to write outside the repository/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
    expect(fs.existsSync(outsidePath)).toBe(false);
  });

  it("rejects an MCP layout resolving to the repository root", async () => {
    // Given a layout that resolves the MCP target to the repository root
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { type: "stdio", command: "docs-server" } },
      }),
    );
    const manifest: BundleManifest = {
      tools: { "claude-code": { mcp: { path: "mcp.json" } } },
    };
    const pathLayout = {
      ...PROJECT_TOOL_MATERIALIZATION_LAYOUT,
      resolveToolTargetPath: (
        _toolName: string,
        _targetName: Parameters<
          typeof PROJECT_TOOL_MATERIALIZATION_LAYOUT.resolveToolTargetPath
        >[1],
        rootDir: string,
      ) => rootDir,
    };

    // When / Then preview and materialization both reject before writing
    expect(() =>
      previewMaterializeBundleWriteTargets({
        repoRoot,
        bundleDir,
        manifest,
        pathLayout,
      }),
    ).toThrow(/Refusing to write outside the repository/);
    await expect(
      materializeBundle({ repoRoot, bundleDir, manifest, pathLayout }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
  });

  it("prompts with the command path for a manual-only OpenCode skill conflict", async () => {
    // Given an existing OpenCode command matching a manual-only skill name
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".opencode", "commands", "ghosts-reframe.md"),
      "user command\n",
    );
    writeFile(
      path.join(bundleDir, "skills", "reframe", "SKILL.md"),
      "---\nname: ghosts:reframe\ndescription: Reframe\n---\nReframe.\n",
    );
    const resolveFileConflict = vi
      .fn()
      .mockResolvedValue({ action: "overwrite" });

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { opencode: { skills: { path: "skills" } } },
      },
      disableModelInvocation: true,
      resolveFileConflict,
    });

    // Then
    expect(resolveFileConflict).toHaveBeenCalledTimes(1);
    expect(resolveFileConflict).toHaveBeenCalledWith("ghosts-reframe.md");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".opencode", "commands", "ghosts-reframe.md"),
        "utf8",
      ),
    ).toContain("Reframe.");
  });

  it
    .skipIf(process.platform === "win32")
    .each(["notes:1.txt", "notes?.txt", "con.txt"])(
    "rejects unsafe nested native filename %s in preview and materialization",
    async (unsafeName) => {
      // Given a native skill directory with an unsafe nested filename
      const repoRoot = createTempDir("skul-repo-");
      const bundleDir = createTempDir("skul-bundle-");
      writeFile(
        path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
        "# react\n",
      );
      writeFile(
        path.join(bundleDir, ".claude", "skills", "react", unsafeName),
        "notes\n",
      );
      const manifest: BundleManifest = {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      };

      // When / Then preview and materialization both reject before writing
      expect(() =>
        previewMaterializeBundleWriteTargets({
          repoRoot,
          bundleDir,
          manifest,
        }),
      ).toThrow(/Refusing to write outside the repository/);
      await expect(
        materializeBundle({ repoRoot, bundleDir, manifest }),
      ).rejects.toThrow(/Refusing to write outside the repository/);
      expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
    },
  );

  it.skipIf(process.platform === "win32")(
    "rejects an empty native directory with an unsafe name in preview and materialization",
    async () => {
      // Given an empty native skill directory with a Windows-unsafe name
      const repoRoot = createTempDir("skul-repo-");
      const bundleDir = createTempDir("skul-bundle-");
      fs.mkdirSync(path.join(bundleDir, ".claude", "skills", "bad:name"), {
        recursive: true,
      });
      const manifest: BundleManifest = {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      };

      // When / Then preview and materialization both reject before writing
      expect(() =>
        previewMaterializeBundleWriteTargets({
          repoRoot,
          bundleDir,
          manifest,
        }),
      ).toThrow(/Refusing to write outside the repository/);
      await expect(
        materializeBundle({ repoRoot, bundleDir, manifest }),
      ).rejects.toThrow(/Refusing to write outside the repository/);
      expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
    },
  );

  it("uses only the translated command root for a manual-only native OpenCode skill", async () => {
    // Given a native OpenCode skills target with a manual-only resolved skill
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(
      path.join(externalSkillDir, "SKILL.md"),
      [
        "---",
        "name: ghosts:reframe",
        "description: Reframe a request",
        "disable-model-invocation: true",
        "---",
        "",
        "Reframe.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { opencode: { skills: { path: ".opencode/skills" } } },
      },
      resolvedBundleItemRefs: new Map([
        [
          "skills/reframe",
          {
            path: externalSkillDir,
            description: "Reframe a request",
          },
        ],
      ]),
    });

    // Then only the command root is created and owned
    expect(result.byTool.opencode!.files).toEqual([
      ".opencode/commands/reframe.md",
    ]);
    expect(result.byTool.opencode!.directories).not.toContain(
      ".opencode/skills",
    );
    expect(fs.existsSync(path.join(repoRoot, ".opencode", "skills"))).toBe(
      false,
    );
  });

  it("rejects a resolved native item selector that traverses", async () => {
    // Given a native skills target and a resolved selector containing ".."
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(
      path.join(externalSkillDir, "SKILL.md"),
      "---\nname: react\ndescription: React\n---\n",
    );

    // When / Then materialization rejects before joining the selector
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: {
            "claude-code": { skills: { path: ".claude/skills" } },
          },
        },
        resolvedBundleItemRefs: new Map([
          ["skills/..", { path: externalSkillDir }],
        ]),
      }),
    ).rejects.toThrow(/Refusing to write outside the repository/);
    expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
  });

  it("throws without calling the callback when the destination is already reserved by a prior file in the same run", async () => {
    // Given — the resolveFileConflict callback writes to a path that's already claimed
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(path.join(bundleDir, ".claude", "skills", "a.md"), "# a\n");
    writeFile(path.join(bundleDir, ".claude", "skills", "b.md"), "# b\n");
    // b.md conflicts with user file; the resolveFileConflict callback overwrites it.
    // Ensure the callback is only called once — a.md is free, b.md triggers the callback.
    writeFile(path.join(repoRoot, ".claude", "skills", "b.md"), "user b\n");

    let callCount = 0;

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      resolveFileConflict: async () => {
        callCount++;
        return { action: "overwrite" };
      },
    });

    // Then — callback called exactly once (for b.md); a.md has no conflict
    expect(callCount).toBe(1);
    expect(result.byTool["claude-code"]!.files).toContain(
      ".claude/skills/a.md",
    );
    expect(result.byTool["claude-code"]!.files).toContain(
      ".claude/skills/b.md",
    );
  });

  it("throws on conflict when no resolveFileConflict callback is provided", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      "user file\n",
    );
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When / Then
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: { "claude-code": { skills: { path: ".claude/skills" } } },
        },
      }),
    ).rejects.toThrowError(/conflict detected/i);
  });

  it("records a referenced agent's directory as a repository-relative path", async () => {
    // Given a bundle whose agent target is the tool's own directory and whose
    // single agent comes from a reference. The description override is what
    // routes the item through translation rather than a verbatim copy, which is
    // the path that resolves the directory the registry ends up recording.
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalAgentPath = path.join(
      createTempDir("skul-external-agent-"),
      "reviewer.md",
    );
    writeFile(
      externalAgentPath,
      [
        "---",
        "name: reviewer",
        "description: Review code for correctness",
        "---",
        "",
        "Review the diff.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { agents: { path: ".claude/agents" } } },
      },
      resolvedBundleItemRefs: new Map([
        [
          "agents/reviewer",
          { path: externalAgentPath, description: "Review only pull requests" },
        ],
      ]),
    });

    // Then the registry names that directory relative to the repository, so a
    // later removal can find it
    expect(result.byTool["claude-code"]!.directories).toEqual([
      ".claude/agents",
      ".claude",
    ]);
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/agents/reviewer.md",
    ]);
  });

  it("leaves no files behind when a later tool's skill cannot be written", async () => {
    // Given a bundle whose second tool's skill collides with a user file
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".cursor", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
      "user file\n",
    );

    // When the bundle is materialized with no way to resolve the collision
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: {
            "claude-code": { skills: { path: ".claude/skills" } },
            cursor: { skills: { path: ".cursor/skills" } },
          },
        },
      }),
    ).rejects.toThrowError(/conflict detected/i);

    // Then the tool processed before the failure wrote nothing
    expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("user file\n");
  });

  it("leaves no files behind when a later tool's agent source is missing", async () => {
    // Given a bundle that declares agents for two tools but ships only one
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "agents", "reviewer.md"),
      "# reviewer\n",
    );

    // When the bundle is materialized
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: {
            "claude-code": { agents: { path: ".claude/agents" } },
            cursor: { agents: { path: ".cursor/agents" } },
          },
        },
      }),
    ).rejects.toThrowError(/bundle target path does not exist/i);

    // Then the tool processed before the failure wrote nothing
    expect(fs.existsSync(path.join(repoRoot, ".claude"))).toBe(false);
  });

  it("leaves no files behind when a later tool's root instruction source is a symlink", async () => {
    // Given a bundle whose codex root instruction is a symlink
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(path.join(bundleDir, "CLAUDE.md"), "bundle root instruction\n");
    fs.symlinkSync(
      path.join(bundleDir, "CLAUDE.md"),
      path.join(bundleDir, "AGENTS.md"),
    );

    // When the bundle is materialized
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: {
            "claude-code": { root_instruction: { path: "CLAUDE.md" } },
            codex: { root_instruction: { path: "AGENTS.md" } },
          },
        },
      }),
    ).rejects.toThrowError(/symlink/i);

    // Then the tool processed before the failure wrote nothing
    expect(fs.existsSync(path.join(repoRoot, "CLAUDE.md"))).toBe(false);
  });

  it("materializes files into each tool's native directory for a multi-tool manifest", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    // Each tool has its own native copy of the file (pre-authored native format).
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".cursor", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: ".claude/skills" } },
          cursor: { skills: { path: ".cursor/skills" } },
        },
      },
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(result.byTool["cursor"]!.files).toEqual([
      ".cursor/skills/react/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
  });

  it("materializes only the selected tool when tools filter is provided", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".cursor", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: ".claude/skills" } },
          cursor: { skills: { path: ".cursor/skills" } },
        },
      },
      tools: ["claude-code"],
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.existsSync(
        path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
      ),
    ).toBe(false);
  });

  it("materializes all tools when tools filter is empty", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".cursor", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: ".claude/skills" } },
          cursor: { skills: { path: ".cursor/skills" } },
        },
      },
      tools: [],
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(result.byTool["cursor"]!.files).toEqual([
      ".cursor/skills/react/SKILL.md",
    ]);
  });

  it("throws when the bundle contains a symlink", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    fs.mkdirSync(path.join(bundleDir, ".claude", "skills"), {
      recursive: true,
    });
    fs.symlinkSync(
      "/etc/passwd",
      path.join(bundleDir, ".claude", "skills", "SKILL.md"),
    );

    // When / Then
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: { "claude-code": { skills: { path: ".claude/skills" } } },
        },
      }),
    ).rejects.toThrowError(/symlink/i);
  });

  it("throws when a bundle entry is a symlink to a directory", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const realDir = createTempDir("skul-real-");
    writeFile(path.join(realDir, "SKILL.md"), "# real\n");
    fs.mkdirSync(path.join(bundleDir, ".claude", "skills"), {
      recursive: true,
    });
    fs.symlinkSync(
      realDir,
      path.join(bundleDir, ".claude", "skills", "subdir"),
    );

    // When / Then
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: { "claude-code": { skills: { path: ".claude/skills" } } },
        },
      }),
    ).rejects.toThrowError(/symlink/i);
  });

  it("throws when a bundle target path is itself a symlink to a directory", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const realDir = createTempDir("skul-real-");
    writeFile(path.join(realDir, "SKILL.md"), "# real\n");
    fs.mkdirSync(path.join(bundleDir, ".claude"), { recursive: true });
    fs.symlinkSync(realDir, path.join(bundleDir, ".claude", "skills"));

    // When / Then
    await expect(
      materializeBundle({
        repoRoot,
        bundleDir,
        manifest: {
          tools: { "claude-code": { skills: { path: ".claude/skills" } } },
        },
      }),
    ).rejects.toThrowError(/symlink/i);
  });
});

// ---------------------------------------------------------------------------
// Canonical-path materialization — exercises materializeCanonicalTarget, which
// translates content from the canonical `skills/`, `commands/`, `agents/`
// directories into tool-specific output files.  All tests above use native
// dotdir paths and bypass this translation path entirely.
// ---------------------------------------------------------------------------

describe("materializeBundle – canonical skill source", () => {
  it("translates a canonical skill to claude-code format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
    });

    // Then — canonical source `skills/` → `.claude/skills/<name>/SKILL.md`
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe(
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "Use React best practices.",
        "",
      ].join("\n"),
    );
  });

  it("translates a canonical skill to cursor format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { cursor: { skills: { path: "skills" } } } },
    });

    // Then — canonical `skills/` → `.cursor/skills/<name>/SKILL.md`
    expect(result.byTool.cursor!.files).toEqual([
      ".cursor/skills/react/SKILL.md",
    ]);
    expect(
      fs.existsSync(
        path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("translates a canonical skill to codex format including policy file", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "next-task", "SKILL.md"),
      [
        "---",
        "name: next-task",
        "description: Handle next queued task",
        "disable-model-invocation: true",
        "---",
        "",
        "Follow TASKS.md.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { codex: { skills: { path: "skills" } } } },
    });

    // Then — manual-only skill → policy file is included
    expect(result.byTool.codex!.files).toEqual([
      ".agents/skills/next-task/SKILL.md",
      ".agents/skills/next-task/agents/openai.yaml",
    ]);
    expect(
      fs.readFileSync(
        path.join(
          repoRoot,
          ".agents",
          "skills",
          "next-task",
          "agents",
          "openai.yaml",
        ),
        "utf8",
      ),
    ).toMatch(/allow_implicit_invocation:\s*false/);
  });

  it.each([
    ["canonical", "skills"],
    ["native", ".agents/skills"],
  ])("shares one skill file across codex and antigravity from %s input", async (_label, sourceRoot) => {
    // Given a skill bundle surfaced for both tools that share .agents/skills
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, sourceRoot, "react", "SKILL.md"),
      "---\nname: react\ndescription: React patterns\n---\nBody.\n",
    );
    const manifest: BundleManifest = {
      tools: {
        codex: { skills: { path: sourceRoot } },
        antigravity: { skills: { path: sourceRoot } },
      },
    };

    // When previewed and materialized without a conflict resolver
    expect(
      previewMaterializeBundleWriteTargets({ repoRoot, bundleDir, manifest }),
    ).toEqual([".agents/skills/react/SKILL.md"]);
    const result = await materializeBundle({ repoRoot, bundleDir, manifest });

    // Then both tools record ownership and the shared file is written once
    expect(result.byTool.codex!.files).toEqual([
      ".agents/skills/react/SKILL.md",
    ]);
    expect(result.byTool.antigravity!.files).toEqual([
      ".agents/skills/react/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents/skills/react/SKILL.md"),
        "utf8",
      ),
    ).toContain("React patterns");
  });

  it.each([
    ["codex", "antigravity"],
    ["antigravity", "codex"],
  ])("rejects incompatible manual-only skill policies for %s followed by %s before writing", async (first, second) => {
    // Given two tools that encode manual-only invocation differently
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills/react/SKILL.md"),
      "---\nname: react\ndescription: React\ndisable-model-invocation: true\n---\nBody.\n",
    );
    const targets = { skills: { path: "skills" } };
    const manifest: BundleManifest = {
      tools: { [first]: targets, [second]: targets },
    };
    const scope = { repoRoot, bundleDir, manifest };

    // When / Then neither order can silently discard a policy
    const conflict = "Conflict detected: .agents/skills/react/SKILL.md";
    expect(() => previewMaterializeBundleWriteTargets(scope)).toThrow(conflict);
    await expect(materializeBundle(scope)).rejects.toThrow(conflict);
    expect(fs.existsSync(path.join(repoRoot, ".agents"))).toBe(false);
  });

  it("rejects different native files sharing a destination before writing", async () => {
    // Given distinct native sources for the same shared skill
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(path.join(bundleDir, ".agents/skills/a/react/SKILL.md"), "First");
    writeFile(
      path.join(bundleDir, ".agents/skills/b/react/SKILL.md"),
      "Second",
    );
    const manifest: BundleManifest = {
      tools: {
        codex: { skills: { path: ".agents/skills/a" } },
        antigravity: { skills: { path: ".agents/skills/b" } },
      },
    };
    const scope = { repoRoot, bundleDir, manifest };

    // When / Then the conflict is visible before either file lands
    const conflict = "Conflict detected: .agents/skills/react/SKILL.md";
    expect(() => previewMaterializeBundleWriteTargets(scope)).toThrow(conflict);
    await expect(materializeBundle(scope)).rejects.toThrow(conflict);
    expect(fs.existsSync(path.join(repoRoot, ".agents"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "rejects identical shared scripts with different permissions before writing",
    async () => {
      // Given distinct native sources for the same shared skill
      const repoRoot = createTempDir("skul-repo-");
      const bundleDir = createTempDir("skul-bundle-");
      const first = path.join(bundleDir, ".agents/skills/a/react/run.sh");
      const second = path.join(bundleDir, ".agents/skills/b/react/run.sh");
      writeFile(first, "First");
      writeFile(second, "First");
      fs.chmodSync(first, 0o644);
      fs.chmodSync(second, 0o755);
      const manifest: BundleManifest = {
        tools: {
          codex: { skills: { path: ".agents/skills/a" } },
          antigravity: { skills: { path: ".agents/skills/b" } },
        },
      };
      const scope = { repoRoot, bundleDir, manifest };

      // When / Then the conflict is visible before either file lands
      const conflict = "Conflict detected: .agents/skills/react/run.sh";
      expect(() => previewMaterializeBundleWriteTargets(scope)).toThrow(
        conflict,
      );
      await expect(materializeBundle(scope)).rejects.toThrow(conflict);
      expect(fs.existsSync(path.join(repoRoot, ".agents"))).toBe(false);
    },
  );

  it("translates a canonical skill to opencode as a skill file", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { opencode: { skills: { path: "skills" } } } },
    });

    // Then — non-manual skill → opencode skill (not command)
    expect(result.byTool.opencode!.files).toEqual([
      ".opencode/skills/react/SKILL.md",
    ]);
  });

  it("materializes canonical skills for multiple tools at once", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: "skills" } },
          cursor: { skills: { path: "skills" } },
          codex: { skills: { path: "skills" } },
        },
      },
    });

    // Then — each tool gets its own translated output
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
    ]);
    expect(result.byTool.cursor!.files).toEqual([
      ".cursor/skills/react/SKILL.md",
    ]);
    expect(result.byTool.codex!.files).toContain(
      ".agents/skills/react/SKILL.md",
    );
    expect(
      fs.existsSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(repoRoot, ".cursor", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(repoRoot, ".agents", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("translates a canonical skill to kiro format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { kiro: { skills: { path: "skills" } } } },
    });

    // Then — canonical `skills/` → `.kiro/skills/<name>/SKILL.md`
    expect(result.byTool.kiro!.files).toEqual([".kiro/skills/react/SKILL.md"]);
    expect(
      fs.existsSync(
        path.join(repoRoot, ".kiro", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("materializes extra skill files from canonical source alongside SKILL.md", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(bundleDir, "skills", "react", "assets", "context.md"),
      "context\n",
    );
    writeFile(
      path.join(bundleDir, "skills", "react", "templates", "component.tsx"),
      "export default () => <div />;\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
    });

    // Then — extra files land in the skill directory alongside SKILL.md
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/react/SKILL.md",
      ".claude/skills/react/assets/context.md",
      ".claude/skills/react/templates/component.tsx",
    ]);
    expect(
      fs.readFileSync(
        path.join(
          repoRoot,
          ".claude",
          "skills",
          "react",
          "assets",
          "context.md",
        ),
        "utf8",
      ),
    ).toBe("context\n");
    expect(
      fs.readFileSync(
        path.join(
          repoRoot,
          ".claude",
          "skills",
          "react",
          "templates",
          "component.tsx",
        ),
        "utf8",
      ),
    ).toBe("export default () => <div />;\n");
  });

  it("materializes extra skill files for all target tools from canonical source", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React development patterns",
        "---",
        "",
        "Use React best practices.",
        "",
      ].join("\n"),
    );
    writeFile(
      path.join(bundleDir, "skills", "react", "assets", "context.md"),
      "context\n",
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: "skills" } },
          cursor: { skills: { path: "skills" } },
          codex: { skills: { path: "skills" } },
        },
      },
    });

    // Then — each tool gets the extra file in its own skill directory
    expect(result.byTool["claude-code"]!.files).toContain(
      ".claude/skills/react/assets/context.md",
    );
    expect(result.byTool.cursor!.files).toContain(
      ".cursor/skills/react/assets/context.md",
    );
    expect(result.byTool.codex!.files).toContain(
      ".agents/skills/react/assets/context.md",
    );
    expect(
      fs.existsSync(
        path.join(
          repoRoot,
          ".claude",
          "skills",
          "react",
          "assets",
          "context.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          repoRoot,
          ".cursor",
          "skills",
          "react",
          "assets",
          "context.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          repoRoot,
          ".agents",
          "skills",
          "react",
          "assets",
          "context.md",
        ),
      ),
    ).toBe(true);
  });
});

describe("materializeBundle – cross-repo bundle item references", () => {
  it("materializes a resolved bundle item reference using the referenced skill's directory", async () => {
    // Given: bundleDir carries no local skill files; the real skill files live
    // in an unrelated directory that stands in for another cached bundle.
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(
      path.join(externalSkillDir, "SKILL.md"),
      [
        "---",
        "name: insane-search",
        "description: Search things fast",
        "---",
        "",
        "Search aggressively.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
      resolvedBundleItemRefs: new Map([
        ["skills/insane-search", { path: externalSkillDir }],
      ]),
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/skills/insane-search/SKILL.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "insane-search", "SKILL.md"),
        "utf8",
      ),
    ).toContain("Search aggressively.");
  });

  it("does not treat per-item .ref.json files as bundle item refs", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "insane-search.ref.json"),
      JSON.stringify({ source: "fivetaku/insane-search" }),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
    });

    // Then
    expect(result.byTool["claude-code"]!.files).toEqual([]);
  });

  it("includes the resolved skill's output path in the write-target preview", () => {
    // Given
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(
      path.join(externalSkillDir, "SKILL.md"),
      "---\nname: insane-search\ndescription: Search things fast\n---\n",
    );

    // When
    const targets = previewMaterializeBundleWriteTargets({
      repoRoot: createTempDir("skul-repo-"),
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
      resolvedBundleItemRefs: new Map([
        ["skills/insane-search", { path: externalSkillDir }],
      ]),
    });

    // Then
    expect(targets).toContain(".claude/skills/insane-search/SKILL.md");
  });

  it("applies disable-model-invocation metadata only to referenced skills", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalSkillDir = createTempDir("skul-external-skill-");
    writeFile(
      path.join(externalSkillDir, "SKILL.md"),
      [
        "---",
        "name: reviewer",
        "description: Review changes",
        "---",
        "",
        "Review the diff.",
        "",
      ].join("\n"),
    );

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { skills: { path: "skills" } } } },
      resolvedBundleItemRefs: new Map([
        [
          "skills/reviewer",
          {
            path: externalSkillDir,
            description: "Review only when explicitly requested",
            disableModelInvocation: true,
          },
        ],
      ]),
    });

    // Then
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "reviewer", "SKILL.md"),
        "utf8",
      ),
    ).toContain("disable-model-invocation: true");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "reviewer", "SKILL.md"),
        "utf8",
      ),
    ).toContain("description: Review only when explicitly requested");
  });
});

describe("materializeBundle – canonical command source", () => {
  it.each([
    "qwen",
    "zcode",
  ] as const)("installs a canonical Markdown command for %s", async (tool) => {
    // Given a reusable Markdown command
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "commands/review.md"),
      "Review the changes.\n",
    );

    // When the selected tool installs it
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { [tool]: { commands: { path: "commands" } } } },
    });

    // Then it receives a Markdown command in its native directory
    expect(
      fs.readFileSync(
        path.join(repoRoot, `.${tool}/commands/review.md`),
        "utf8",
      ),
    ).toContain("Review the changes.");
  });

  it("translates a canonical command to claude-code format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "commands", "review.md"),
      [
        "---",
        "description: Review staged changes",
        "---",
        "",
        "Review the staged changes.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { commands: { path: "commands" } } },
      },
    });

    // Then — canonical `commands/` → `.claude/commands/<name>.md`
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/commands/review.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "commands", "review.md"),
        "utf8",
      ),
    ).toContain("Review the staged changes.");
  });

  it("translates a canonical command to cursor format (strips frontmatter)", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "commands", "review.md"),
      [
        "---",
        "description: Review staged changes",
        "---",
        "",
        "Review the staged changes.",
        "",
      ].join("\n"),
    );

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { cursor: { commands: { path: "commands" } } } },
    });

    // Then — Cursor commands have no frontmatter (raw body only)
    const content = fs.readFileSync(
      path.join(repoRoot, ".cursor", "commands", "review.md"),
      "utf8",
    );
    expect(content).not.toContain("---");
    expect(content).toContain("Review the staged changes.");
  });
});

describe("materializeBundle – canonical agent source", () => {
  it("applies a description override to a referenced subagent", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    const externalAgentPath = path.join(
      createTempDir("skul-external-agent-"),
      "reviewer.md",
    );
    writeFile(
      externalAgentPath,
      [
        "---",
        "name: code-reviewer",
        "description: Review code for correctness",
        "---",
        "",
        "Review the diff.",
        "",
      ].join("\n"),
    );

    // When
    await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { agents: { path: "agents" } } } },
      resolvedBundleItemRefs: new Map([
        [
          "agents/reviewer",
          {
            path: externalAgentPath,
            description: "Review only pull requests",
          },
        ],
      ]),
    });

    // Then
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "agents", "reviewer.md"),
        "utf8",
      ),
    ).toContain("description: Review only pull requests");
  });

  it("translates a canonical agent to claude-code format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "agents", "reviewer.md"),
      [
        "---",
        "name: code-reviewer",
        "description: Review code for correctness",
        "---",
        "",
        "Review the diff.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { "claude-code": { agents: { path: "agents" } } } },
    });

    // Then — canonical `agents/` → `.claude/agents/<name>.md`
    expect(result.byTool["claude-code"]!.files).toEqual([
      ".claude/agents/code-reviewer.md",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "agents", "code-reviewer.md"),
        "utf8",
      ),
    ).toContain("name: code-reviewer");
  });

  it("translates a canonical agent to codex TOML format", async () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "agents", "reviewer.md"),
      [
        "---",
        "name: code-reviewer",
        "description: Review code for correctness",
        "---",
        "",
        "Review the diff.",
        "",
      ].join("\n"),
    );

    // When
    const result = await materializeBundle({
      repoRoot,
      bundleDir,
      manifest: { tools: { codex: { agents: { path: "agents" } } } },
    });

    // Then — canonical `agents/` → `.codex/agents/<name>.toml`
    expect(result.byTool.codex!.files).toEqual([
      ".codex/agents/code-reviewer.toml",
    ]);
    const tomlContent = fs.readFileSync(
      path.join(repoRoot, ".codex", "agents", "code-reviewer.toml"),
      "utf8",
    );
    expect(tomlContent).toContain('name = "code-reviewer"');
    expect(tomlContent).toContain('developer_instructions = """');
  });
});

describe("previewMaterializeBundleWriteTargets", () => {
  it("returns sorted repo-relative paths for a native-path skill bundle", () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".claude", "skills", "vue", "SKILL.md"),
      "# vue\n",
    );

    // When
    const targets = previewMaterializeBundleWriteTargets({
      repoRoot,
      bundleDir,
      manifest: {
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
    });

    // Then
    expect(targets).toEqual([
      ".claude/skills/react/SKILL.md",
      ".claude/skills/vue/SKILL.md",
    ]);
  });

  it("returns translated paths for a canonical skill bundle", () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, "skills", "react", "SKILL.md"),
      [
        "---",
        "name: react",
        "description: React patterns",
        "---",
        "",
        "Use React.",
        "",
      ].join("\n"),
    );

    // When
    const targets = previewMaterializeBundleWriteTargets({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: "skills" } },
          cursor: { skills: { path: "skills" } },
        },
      },
    });

    // Then — both tools' translated paths appear
    expect(targets).toContain(".claude/skills/react/SKILL.md");
    expect(targets).toContain(".cursor/skills/react/SKILL.md");
  });

  it("respects the tools filter", () => {
    // Given
    const repoRoot = createTempDir("skul-repo-");
    const bundleDir = createTempDir("skul-bundle-");
    writeFile(
      path.join(bundleDir, ".claude", "skills", "react", "SKILL.md"),
      "# react\n",
    );
    writeFile(
      path.join(bundleDir, ".cursor", "skills", "react", "SKILL.md"),
      "# react\n",
    );

    // When
    const targets = previewMaterializeBundleWriteTargets({
      repoRoot,
      bundleDir,
      manifest: {
        tools: {
          "claude-code": { skills: { path: ".claude/skills" } },
          cursor: { skills: { path: ".cursor/skills" } },
        },
      },
      tools: ["claude-code"],
    });

    // Then — only claude-code paths returned
    expect(targets).toEqual([".claude/skills/react/SKILL.md"]);
  });
});

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}
