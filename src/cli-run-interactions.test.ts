import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  createHelpText,
  createPromptClientForSelections,
  parseCliArgs,
} from "./cli";
import {
  assertAgentsDocument,
  assertClaudeDocument,
  createHomeDir,
  createLinkedWorktree,
  createPromptClientStub,
  createRemoteBundleSource,
  createRepository,
  createSyncRepository,
  expectAgentsDocument,
  expectClaudeDocument,
  fingerprintFile,
  formatExpectedRootInstructionDocument,
  formatRootInstructionBundleBlock,
  formatTrackedRootInstructionShadowBlock,
  pathExists,
  pushSyncRepositoryUpdate,
  readGitIndexFlag,
  renderBundleListOutput,
  runGit,
  setupSharedRootInstructionBundles,
  tempDirs,
  updateRemoteBundleSource,
  writeBundleFile,
  writeManifest,
  writeRootInstructionBundleFixture,
} from "./cli.test-support";
import { detectGitContext } from "./git-context";
import { assertTrackedShadowSafety, run } from "./index";
import {
  createEmptyRegistry,
  readRegistryFile,
  upsertRepoState,
  upsertWorktreeState,
  writeRegistryFile,
} from "./registry";
import { renderTrackedRootInstructionShadow } from "./root-instruction-render";

describe("run", () => {
  it("dry-runs add without writing any files", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );

    // When
    const output = await run(["add", "react-expert", "--dry-run"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });

    // Then: output describes intent without materializing files
    expect(output).toMatch(/DRY RUN/);
    expect(output).toContain("react-expert");
    expect(
      fs.existsSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      ),
    ).toBe(false);
  });

  it("dry-runs remove without deleting any files", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "react-expert"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });

    // When
    const output = await run(["remove", "react-expert", "--dry-run"], {
      homeDir,
      cwd: repoRoot,
    });

    // Then: output describes intent without deleting files
    expect(output).toMatch(/DRY RUN/);
    expect(output).toContain("react-expert");
    expect(
      fs.existsSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("dry-runs reset without deleting any files", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "react-expert"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });

    // When
    const output = await run(["reset", "--dry-run"], {
      homeDir,
      cwd: repoRoot,
    });

    // Then: output describes intent without deleting files
    expect(output).toMatch(/DRY RUN/);
    expect(output).toContain(".claude/skills/react/SKILL.md");
    expect(
      fs.existsSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("errors when add is run without a source or bundle name", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const { createHeadlessPromptClient } = await import("./cli");

    // When / Then
    await expect(
      run(["add"], {
        homeDir,
        cwd: repoRoot,
        prompts: createHeadlessPromptClient(),
      }),
    ).rejects.toThrowError(/Command add requires a source or bundle name/);
  });

  it("errors in headless mode when a modified managed file would be deleted", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const { createHeadlessPromptClient } = await import("./cli");

    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    await run(["add", "react-expert"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });
    fs.writeFileSync(
      path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
      "# modified\n",
    );

    // When / Then: headless client throws instead of prompting
    await expect(
      run(["reset"], {
        homeDir,
        cwd: repoRoot,
        prompts: createHeadlessPromptClient(),
      }),
    ).rejects.toThrowError(
      /Modified managed file blocks reset in headless mode/,
    );
  });

  it("throws in headless mode when a file conflict is encountered", async () => {
    // Given
    const { createHeadlessPromptClient } = await import("./cli");

    // When / Then
    await expect(
      createHeadlessPromptClient().resolveFileConflict("AGENTS.md"),
    ).rejects.toThrowError(/file already exists \(headless mode\)/i);
  });

  it("throws in headless mode when an MCP server conflict is encountered", async () => {
    // Given
    const { createHeadlessPromptClient } = await import("./cli");

    // When / Then
    await expect(
      createHeadlessPromptClient().resolveMcpServerConflict({
        serverName: "docs",
        configPath: ".mcp.json",
      }),
    ).rejects.toThrowError(
      /MCP server "docs" is already declared in \.mcp\.json \(headless mode\)/,
    );
  });

  it.each([
    ["keep-existing", { action: "keep-existing" }],
    ["use-bundle", { action: "use-bundle" }],
  ] as const)("returns the selected MCP conflict resolution: %s", async (choice, expected) => {
    // Given an interactive choice for an MCP server collision
    const select = vi.fn().mockResolvedValue(choice);
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: () => false,
      select,
    });
    const { createPromptClientForSelections } = await import("./cli");

    // When the user resolves the conflict
    const resolution = await createPromptClientForSelections(
      [],
      loadPrompts,
    ).resolveMcpServerConflict({ serverName: "docs", configPath: ".mcp.json" });

    // Then the selected action is returned and the conflict is named
    expect(resolution).toEqual(expected);
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(".mcp.json"),
      }),
    );
  });

  it("omits use-bundle when the existing MCP declaration cannot be replaced", async () => {
    // Given an MCP conflict whose declaration Skul cannot safely replace
    const select = vi.fn().mockResolvedValue("keep-existing");
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: () => false,
      select,
    });
    const { createPromptClientForSelections } = await import("./cli");

    // When the user resolves the conflict
    const resolution = await createPromptClientForSelections(
      [],
      loadPrompts,
    ).resolveMcpServerConflict({
      serverName: "docs",
      configPath: ".codex/config.toml",
      canUseBundle: false,
    });

    // Then only keep-existing and cancel are offered
    expect(resolution).toEqual({ action: "keep-existing" });
    const prompt = select.mock.calls[0]?.[0] as {
      options: Array<{ value: string }>;
    };
    expect(prompt.options.map((option) => option.value)).toEqual([
      "keep-existing",
      "cancel",
    ]);
  });

  it("aborts when the MCP conflict prompt is cancelled", async () => {
    // Given a cancelled MCP conflict prompt
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: (value: unknown) => value === "cancel",
      select: async () => "cancel",
    });
    const { createPromptClientForSelections } = await import("./cli");

    // When / Then cancellation aborts conflict resolution
    await expect(
      createPromptClientForSelections([], loadPrompts).resolveMcpServerConflict(
        { serverName: "docs", configPath: ".mcp.json" },
      ),
    ).rejects.toThrow("MCP server conflict cancelled: docs");
  });

  it.each([
    "skip",
    "replace",
  ] as const)("returns %s from the symlink prompt with skip selected by default", async (action) => {
    // Given an interactive choice for an app-owned symlink
    const select = vi.fn().mockResolvedValue(action);
    const loadPrompts = vi
      .fn()
      .mockResolvedValue({ isCancel: () => false, select });
    const prompts = createPromptClientForSelections([], loadPrompts);

    // When the user resolves the link conflict
    const resolution = await prompts.resolveSymlinkConflict(
      ".claude/skills/ego-browser",
      "/app/skills",
    );

    // Then the selected action is returned and skipping was the default
    expect(resolution).toEqual({ action });
    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        initialValue: "skip",
        message: expect.stringContaining("/app/skills"),
      }),
    );
  });

  it.each([
    "cancel",
    Symbol("cancel"),
  ])("aborts when the symlink prompt is cancelled (%s)", async (choice) => {
    // Given either the cancel option or a terminal cancellation
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: (value: unknown) => typeof value === "symbol",
      select: async () => choice,
    });

    // When / Then cancellation aborts conflict resolution
    await expect(
      createPromptClientForSelections([], loadPrompts).resolveSymlinkConflict(
        ".claude/skills/ego-browser",
        "/app/skills",
      ),
    ).rejects.toThrow("Symlink conflict cancelled");
  });

  it("returns overwrite when the user confirms the interactive conflict prompt", async () => {
    // Given
    const confirm = vi.fn().mockResolvedValue(true);
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: () => false,
      confirm,
    });
    const { createPromptClientForSelections } = await import("./cli");

    // When
    const resolution = await createPromptClientForSelections(
      [],
      loadPrompts,
    ).resolveFileConflict("CLAUDE.md");

    // Then
    expect(resolution).toEqual({ action: "overwrite" });
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("CLAUDE.md"),
      }),
    );
  });

  it("throws when the user declines the interactive conflict prompt", async () => {
    // Given
    const confirm = vi.fn().mockResolvedValue(false);
    const loadPrompts = vi.fn().mockResolvedValue({
      isCancel: () => false,
      confirm,
    });
    const { createPromptClientForSelections } = await import("./cli");

    // When / Then
    await expect(
      createPromptClientForSelections([], loadPrompts).resolveFileConflict(
        "CLAUDE.md",
      ),
    ).rejects.toThrowError(/conflict not resolved/i);
  });

  it("explains Space and Enter roles in multiselect prompts", async () => {
    // Given
    const multiselect = vi
      .fn()
      .mockResolvedValueOnce(["skills/review"])
      .mockResolvedValueOnce(["codex"]);
    const loadPrompts = async () =>
      ({
        isCancel: () => false,
        multiselect,
      }) as unknown as typeof import("@clack/prompts");
    const prompts = createPromptClientForSelections([], loadPrompts);

    // When
    await expect(
      prompts.selectBundleItems(["skills/review"], []),
    ).resolves.toEqual(["skills/review"]);
    await expect(prompts.selectAgents(["codex"])).resolves.toEqual(["codex"]);

    // Then
    expect(multiselect).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        message: expect.stringMatching(/Space toggles choices; Enter confirms/),
      }),
    );
    expect(multiselect).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        message: expect.stringMatching(/Space toggles choices; Enter confirms/),
      }),
    );
  });

  it("activates headless mode via SKUL_NO_TUI environment variable", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();

    // When / Then: SKUL_NO_TUI=1 still rejects the unscoped add form before prompting.
    process.env["SKUL_NO_TUI"] = "1";
    try {
      await expect(
        run(["add"], {
          homeDir,
          cwd: repoRoot,
          prompts: createPromptClientStub(),
        }),
      ).rejects.toThrowError(/Command add requires a source or bundle name/);
    } finally {
      delete process.env["SKUL_NO_TUI"];
    }
  });

  it("does not open a global bundle selector when add is run without arguments", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const selectBundle = vi.fn().mockResolvedValue({ bundle: "react-expert" });

    // When / Then
    await expect(
      run(["add"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectBundle }),
      }),
    ).rejects.toThrowError(/Command add requires a source or bundle name/);

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
  });

  it("selects a bundle from a multi-bundle source when the single source argument has no repo-slug bundle", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/sjquant/ghosts", "codex", {
      name: "codex",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "core",
      source: "github.com/sjquant/ghosts",
    });

    // When
    await expect(
      run(["add", "sjquant/ghosts"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectBundle }),
      }),
    ).resolves.toBe("Applied core for codex");

    // Then
    expect(selectBundle).toHaveBeenCalledWith("github.com/sjquant/ghosts");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# wdd\n");
  });

  it("selects agents before opening a source-scoped bundle picker", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const promptOrder: string[] = [];
    const selectAgents = vi.fn().mockImplementation(async () => {
      promptOrder.push("agents");
      return ["codex"];
    });
    const selectBundle = vi.fn().mockImplementation(async () => {
      promptOrder.push("bundle");
      return {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
      };
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".cursor/skills/wdd/SKILL.md",
      "# cursor wdd\n",
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectAgents, selectBundle }),
      }),
    ).resolves.toBe("Applied core for codex");

    // Then
    expect(promptOrder).toEqual(["agents", "bundle"]);
    expect(selectAgents).toHaveBeenCalledWith(["codex", "cursor"]);
    expect(selectBundle).toHaveBeenCalledWith("github.com/sjquant/ghosts", [
      "codex",
    ]);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# wdd\n");
    expect(
      pathExists(path.join(repoRoot, ".cursor", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
  });

  it("adds every bundle from a source when add uses all", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "extras", {
      name: "extras",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/core/SKILL.md",
      "# core\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/extras/SKILL.md",
      "# extras\n",
    );

    // When
    await expect(
      run(["add", "github.com/user/ai-vault", "--all"], {
        homeDir,
        cwd: repoRoot,
      }),
    ).resolves.toBe("Applied core for codex\nApplied extras for codex");

    // Then
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "core", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# core\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "extras", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# extras\n");
  });

  it.each([
    {
      scope: "project",
      args: [],
      root: "cwd" as const,
      instructionPath: "AGENTS.md",
    },
    {
      scope: "global",
      args: ["--global"],
      root: "homeDir" as const,
      instructionPath: ".codex/AGENTS.md",
    },
  ])("continues $scope add --all after a reference fails and preserves shared instructions", async ({
    args,
    root,
    instructionPath,
  }) => {
    // Given: two bundles share instructions; a third installs an independent skill
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "core", {
      tools: {
        codex: {
          skills: { path: ".agents/skills" },
          root_instruction: { path: "AGENTS.md" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      source,
      "core",
      ".agents/skills/core/SKILL.md",
      "# core v1\n",
    );
    writeBundleFile(homeDir, source, "core", "AGENTS.md", "# core v1\n");
    writeManifest(homeDir, source, "extras", {
      tools: { codex: { root_instruction: { path: "AGENTS.md" } } },
    });
    writeBundleFile(homeDir, source, "extras", "AGENTS.md", "# extras v1\n");
    writeManifest(homeDir, source, "z-skills", {
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "z-skills",
      ".agents/skills/extra/SKILL.md",
      "# skill v1\n",
    );
    const options = {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    };
    await run(["add", source, "--all", ...args], options);
    const instructionFile = path.join(options[root], instructionPath);
    const instructionsBefore = fs.readFileSync(instructionFile, "utf8");
    writeBundleFile(homeDir, source, "core", "AGENTS.md", "# core v2\n");
    writeBundleFile(homeDir, source, "extras", "AGENTS.md", "# extras v2\n");
    writeBundleFile(
      homeDir,
      source,
      "core",
      "skul.refs.json",
      JSON.stringify({
        refs: [
          {
            target: "skills",
            name: "missing",
            source: "user/ai-vault",
            bundle: "missing",
            item: "skills/missing",
          },
        ],
      }),
    );
    writeBundleFile(
      homeDir,
      source,
      "z-skills",
      ".agents/skills/extra/SKILL.md",
      "# skill v2\n",
    );

    // When: bulk add encounters the broken bundle before the healthy bundle
    const output = await run(["add", source, "--all", ...args], options);

    // Then: the failure is reported, the installed bundle survives, and the later skill is updated
    expect(output).toMatch(
      /ERROR: Failed to apply core:.*Bundle not found: missing/s,
    );
    expect(output).toMatch(
      /Failed to apply extras: Cannot update shared root instruction/,
    );
    expect(output).toContain("Applied z-skills");
    expect(fs.readFileSync(instructionFile, "utf8")).toBe(instructionsBefore);
    const skillRoot = path.join(options[root], ".agents", "skills");
    expect(
      fs.readFileSync(path.join(skillRoot, "core", "SKILL.md"), "utf8"),
    ).toBe("# core v1\n");
    expect(
      fs.readFileSync(path.join(skillRoot, "extra", "SKILL.md"), "utf8"),
    ).toBe("# skill v2\n");
  });

  it.each([
    { scope: "project", args: [], root: "cwd" as const },
    { scope: "global", args: ["--global"], root: "homeDir" as const },
  ])("stops $scope add --all when the user cancels a symlink conflict", async ({
    args,
    root,
  }) => {
    // Given: the first bundle conflicts with a symlink and a second bundle is ready to install
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "core", {
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeManifest(homeDir, source, "extras", {
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "core",
      ".agents/skills/core/SKILL.md",
      "# core\n",
    );
    writeBundleFile(
      homeDir,
      source,
      "extras",
      ".agents/skills/extras/SKILL.md",
      "# extras\n",
    );
    const roots = { cwd: repoRoot, homeDir };
    const skillRoot = path.join(roots[root], ".agents/skills");
    fs.mkdirSync(skillRoot, { recursive: true });
    const link = path.join(skillRoot, "core");
    fs.symlinkSync(path.join(homeDir, "external"), link);
    const interactivePrompts = createPromptClientForSelections(
      [],
      vi.fn().mockResolvedValue({
        isCancel: () => false,
        select: async () => "cancel",
      }),
    );

    // When: the user chooses Cancel in the real symlink prompt
    const adding = run(["add", source, "--all", ...args], {
      ...roots,
      prompts: createPromptClientStub({
        resolveSymlinkConflict: interactivePrompts.resolveSymlinkConflict,
      }),
    });

    // Then: cancellation stops the batch before the second bundle is installed
    await expect(adding).rejects.toThrow("Symlink conflict cancelled");
    expect(fs.readlinkSync(link)).toBe(path.join(homeDir, "external"));
    expect(fs.existsSync(path.join(skillRoot, "extras"))).toBe(false);
  });

  it("explains denied access during global bulk updates and updates later bundles", async () => {
    // Given: an installed skill directory no longer allows its owner to remove files
    const homeDir = createHomeDir();
    const source = "github.com/user/ai-vault";
    writeManifest(homeDir, source, "core", {
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeManifest(homeDir, source, "extras", {
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      source,
      "core",
      ".agents/skills/core/SKILL.md",
      "# core\n",
    );
    writeBundleFile(
      homeDir,
      source,
      "extras",
      ".agents/skills/extras/SKILL.md",
      "# extras v1\n",
    );
    const args = ["add", "--global", source, "--all"];
    const options = { homeDir, prompts: createPromptClientStub() };
    await run(args, options);
    writeBundleFile(
      homeDir,
      source,
      "extras",
      ".agents/skills/extras/SKILL.md",
      "# extras v2\n",
    );
    const lockedDirectory = path.join(homeDir, ".agents/skills/core");
    const lockedFile = path.join(lockedDirectory, "SKILL.md");
    fs.chmodSync(lockedDirectory, 0o500);

    try {
      // When: a bulk update encounters a real filesystem permission error
      const output = await run(args, options);

      // Then: the error retains its path, explains recovery, and leaves later updates running
      expect(output).toContain("Failed to apply core: EACCES");
      expect(output).toContain(lockedFile);
      expect(output).toContain(
        "Check ownership and write permissions for this path and its parent directory",
      );
      expect(output).toContain(
        "restore their ownership and retry without sudo",
      );
      expect(output).toContain("Applied extras");
      expect(
        fs.readFileSync(
          path.join(homeDir, ".agents/skills/extras/SKILL.md"),
          "utf8",
        ),
      ).toBe("# extras v2\n");
    } finally {
      fs.chmodSync(lockedDirectory, 0o700);
    }
  });

  it("reconciles a removed source bundle through the removal safety lifecycle", async () => {
    // Given: two bundles from one source and one bundle from another source
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const source = createRemoteBundleSource(homeDir, {
      source: "github.com/user/ai-vault",
      bundle: "core",
      manifest: {
        name: "core",
        tools: { codex: { skills: { path: ".agents/skills" } } },
      },
      files: {
        ".agents/skills/core/SKILL.md": "# core\n",
      },
    });
    updateRemoteBundleSource(source.remoteRepoPath, "extras", {
      "manifest.json": `${JSON.stringify(
        {
          name: "extras",
          tools: { codex: { skills: { path: ".agents/skills" } } },
        },
        null,
        2,
      )}\n`,
      ".agents/skills/extras/SKILL.md": "# extras\n",
    });
    const otherSource = createRemoteBundleSource(homeDir, {
      source: "github.com/other/ai-vault",
      bundle: "other",
      manifest: {
        name: "other",
        tools: { codex: { skills: { path: ".agents/skills" } } },
      },
      files: {
        ".agents/skills/other/SKILL.md": "# other\n",
      },
    });

    await run(["add", source.source, "--all"], { homeDir, cwd: repoRoot });
    await run(["add", otherSource.source, otherSource.bundle], {
      homeDir,
      cwd: repoRoot,
    });

    const removedBundleFile = path.join(
      repoRoot,
      ".agents",
      "skills",
      "extras",
      "SKILL.md",
    );
    fs.writeFileSync(removedBundleFile, "# locally modified extras\n");
    fs.rmSync(path.join(source.remoteRepoPath, "extras"), {
      recursive: true,
      force: true,
    });
    runGit(source.remoteRepoPath, ["add", "-A"]);
    runGit(source.remoteRepoPath, ["commit", "-m", "Remove extras bundle"]);

    // When: the refreshed source would remove a locally modified managed file
    const declineRemoval = vi.fn(async () => false);
    await expect(
      run(["add", source.source, "--all"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          confirmManagedFileRemoval: declineRemoval,
        }),
      }),
    ).rejects.toThrowError(
      /Removal aborted because a modified managed file was kept/,
    );

    // Then: declining leaves the stale bundle and its local edit untouched
    expect(declineRemoval).toHaveBeenCalledWith(
      ".agents/skills/extras/SKILL.md",
      "remove",
    );
    expect(fs.readFileSync(removedBundleFile, "utf8")).toBe(
      "# locally modified extras\n",
    );
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual(
      expect.objectContaining({
        bundle: "extras",
        source: source.source,
      }),
    );

    // When: the user accepts the managed-file removal on the next refresh
    await expect(
      run(["add", source.source, "--all"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          confirmManagedFileRemoval: async () => true,
        }),
      }),
    ).resolves.toMatch(/Removed extras[\s\S]*Applied core/);

    // Then: the disappeared bundle is gone, while current and other-source bundles remain
    expect(pathExists(removedBundleFile)).toBe(false);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "core", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# core\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "other", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# other\n");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const gitContext = detectGitContext({ cwd: repoRoot })!;
    expect(
      registry.repos[gitContext.repoFingerprint]?.desired_state.map(
        ({ bundle, source: bundleSource }) => ({
          bundle,
          source: bundleSource,
        }),
      ),
    ).toEqual([
      { bundle: "core", source: source.source },
      { bundle: "other", source: otherSource.source },
    ]);
    expect(
      Object.keys(
        registry.worktrees[gitContext.worktreeId]!.materialized_state.bundles,
      ).sort(),
    ).toEqual(["core", "other"]);
  });

  it("refreshes a registry-pinned source before whole-source add", async () => {
    // Given: a source pinned to stable while its default branch diverges
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      bundle: "core",
      manifest: {
        name: "core",
        tools: { codex: { skills: { path: ".agents/skills" } } },
      },
      files: {
        ".agents/skills/core/SKILL.md": "# initial\n",
      },
    });
    runGit(remoteSource.remoteRepoPath, ["checkout", "-b", "stable"]);
    updateRemoteBundleSource(remoteSource.remoteRepoPath, remoteSource.bundle, {
      ".agents/skills/core/SKILL.md": "# stable v1\n",
    });
    runGit(remoteSource.remoteRepoPath, ["checkout", "main"]);
    updateRemoteBundleSource(remoteSource.remoteRepoPath, remoteSource.bundle, {
      ".agents/skills/core/SKILL.md": "# main v2\n",
    });
    await run(["add", remoteSource.source, "--all", "--ref", "stable"], {
      homeDir,
      cwd: repoRoot,
    });
    runGit(remoteSource.remoteRepoPath, ["checkout", "stable"]);
    const stableUpdatedCommit = updateRemoteBundleSource(
      remoteSource.remoteRepoPath,
      remoteSource.bundle,
      {
        ".agents/skills/core/SKILL.md": "# stable v2\n",
      },
    );
    runGit(remoteSource.remoteRepoPath, ["checkout", "main"]);

    // When: the whole source is added again without an explicit ref
    await expect(
      run(["add", remoteSource.source, "--all"], { homeDir, cwd: repoRoot }),
    ).resolves.toBe("Applied core for codex (Updated)");

    // Then: the pinned ref is refreshed and materialized
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "core", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# stable v2\n");
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const repoEntry =
      registry.repos[detectGitContext({ cwd: repoRoot })!.repoFingerprint]!;
    expect(repoEntry.desired_state[0]).toMatchObject({
      ref: "stable",
      resolved_ref: "stable",
      resolved_commit: stableUpdatedCommit,
    });
  });

  it("dry-runs all bundles from an uncached source without creating local state", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();

    // When
    await expect(
      run(["add", "github.com/user/ai-vault", "--all", "--dry-run"], {
        homeDir,
        cwd: repoRoot,
      }),
    ).resolves.toBe(
      "(would clone github.com/user/ai-vault)\nDRY RUN: Would apply all bundles from github.com/user/ai-vault",
    );

    // Then
    expect(
      pathExists(
        path.join(
          homeDir,
          ".skul",
          "library",
          "github.com",
          "user",
          "ai-vault",
        ),
      ),
    ).toBe(false);
    expect(pathExists(path.join(homeDir, ".skul", "registry.json"))).toBe(
      false,
    );
    expect(pathExists(path.join(repoRoot, ".agents"))).toBe(false);
  });

  it("dry-runs all cached bundles without refreshing or writing local state", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".agents/skills/core/SKILL.md",
      "# core\n",
    );

    // When
    await expect(
      run(["add", "github.com/user/ai-vault", "--all", "--dry-run"], {
        homeDir,
        cwd: repoRoot,
      }),
    ).resolves.toBe("DRY RUN: Would apply core for codex");

    // Then
    expect(pathExists(path.join(homeDir, ".skul", "registry.json"))).toBe(
      false,
    );
    expect(
      pathExists(path.join(repoRoot, ".agents", "skills", "core", "SKILL.md")),
    ).toBe(false);
  });

  it("adds every globally installable bundle from a source when global add uses all", async () => {
    // Given
    const homeDir = createHomeDir();
    writeManifest(homeDir, "github.com/user/ai-vault", "core", {
      name: "core",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "extras", {
      name: "extras",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "core",
      ".claude/skills/core/SKILL.md",
      "# core\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "extras",
      ".agents/skills/extras/SKILL.md",
      "# extras\n",
    );

    // When
    await expect(
      run(["add", "--global", "github.com/user/ai-vault", "--all"], {
        homeDir,
      }),
    ).resolves.toBe(
      "Applied core globally for claude-code\nApplied extras globally for codex",
    );

    // Then
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "core", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# core\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".agents", "skills", "extras", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# extras\n");
  });

  it("reconciles a removed global source bundle through the removal safety lifecycle", async () => {
    // Given: two bundles from one source and one globally installed bundle from another source
    const homeDir = createHomeDir();
    const source = createRemoteBundleSource(homeDir, {
      source: "github.com/user/global-ai-vault",
      bundle: "core",
      manifest: {
        name: "core",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/core/SKILL.md": "# core\n",
      },
    });
    updateRemoteBundleSource(source.remoteRepoPath, "extras", {
      "manifest.json": `${JSON.stringify(
        {
          name: "extras",
          tools: {
            "claude-code": { skills: { path: ".claude/skills" } },
          },
        },
        null,
        2,
      )}\n`,
      ".claude/skills/extras/SKILL.md": "# extras\n",
    });
    const otherSource = createRemoteBundleSource(homeDir, {
      source: "github.com/other/global-ai-vault",
      bundle: "other",
      manifest: {
        name: "other",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/other/SKILL.md": "# other\n",
      },
    });

    await run(["add", "--global", source.source, "--all"], { homeDir });
    await run(["add", "--global", otherSource.source, otherSource.bundle], {
      homeDir,
    });

    const removedBundleFile = path.join(
      homeDir,
      ".claude",
      "skills",
      "extras",
      "SKILL.md",
    );
    fs.writeFileSync(removedBundleFile, "# locally modified extras\n");
    fs.rmSync(path.join(source.remoteRepoPath, "extras"), {
      recursive: true,
      force: true,
    });
    runGit(source.remoteRepoPath, ["add", "-A"]);
    runGit(source.remoteRepoPath, ["commit", "-m", "Remove extras bundle"]);

    // When: the refreshed source would remove a locally modified managed file
    const declineRemoval = vi.fn(async () => false);
    await expect(
      run(["add", "--global", source.source, "--all"], {
        homeDir,
        prompts: createPromptClientStub({
          confirmManagedFileRemoval: declineRemoval,
        }),
      }),
    ).rejects.toThrowError(
      /Removal aborted because a modified managed file was kept/,
    );

    // Then: declining leaves the stale global bundle and its local edit untouched
    expect(declineRemoval).toHaveBeenCalledWith(
      ".claude/skills/extras/SKILL.md",
      "remove",
    );
    expect(fs.readFileSync(removedBundleFile, "utf8")).toBe(
      "# locally modified extras\n",
    );
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).global,
    ).toMatchObject({
      desired_state: expect.arrayContaining([
        expect.objectContaining({
          bundle: "extras",
          source: source.source,
        }),
      ]),
    });

    // When: the user accepts the managed-file removal on the next refresh
    await expect(
      run(["add", "--global", source.source, "--all"], {
        homeDir,
        prompts: createPromptClientStub({
          confirmManagedFileRemoval: async () => true,
        }),
      }),
    ).resolves.toMatch(/Removed global extras[\s\S]*Applied core globally/);

    // Then: the disappeared bundle is gone, while current and other-source bundles remain
    expect(pathExists(removedBundleFile)).toBe(false);
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "core", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# core\n");
    expect(
      fs.readFileSync(
        path.join(homeDir, ".claude", "skills", "other", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# other\n");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    expect(
      registry.global?.desired_state.map(
        ({ bundle, source: bundleSource }) => ({
          bundle,
          source: bundleSource,
        }),
      ),
    ).toEqual([
      { bundle: "core", source: source.source },
      { bundle: "other", source: otherSource.source },
    ]);
    expect(
      Object.keys(registry.global!.materialized_state.bundles).sort(),
    ).toEqual(["core", "other"]);
  });

  it("installs all available agents without prompting when add uses yes", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const selectAgents = vi.fn(async () => {
      throw new Error("selectAgents should not be called");
    });
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".cursor/skills/wdd/SKILL.md",
      "# cursor wdd\n",
    );

    // When
    await expect(
      run(["add", "react-expert", "-y"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectAgents }),
      }),
    ).resolves.toBe("Applied react-expert for codex, cursor");

    // Then
    expect(selectAgents).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# wdd\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".cursor", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# cursor wdd\n");
  });

  it("selects items across source-scoped bundles without selecting a bundle first", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const promptOrder: string[] = [];
    const selectAgents = vi.fn().mockImplementation(async () => {
      promptOrder.push("agents");
      return ["codex"];
    });
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) => {
        promptOrder.push("items");
        return choices
          .filter(
            (choice) =>
              choice.label.endsWith("core: skills/wdd") ||
              choice.label.endsWith("sandbox: skills/audit"),
          )
          .map((choice) => choice.value);
      },
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".cursor/skills/wdd/SKILL.md",
      "# cursor wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".cursor/skills/audit/SKILL.md",
      "# cursor audit\n",
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--select-items"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          selectAgents,
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe(
      "Applied core for codex: skills/wdd\nApplied sandbox for codex: skills/audit",
    );

    // Then
    expect(promptOrder).toEqual(["agents", "items"]);
    expect(selectBundle).not.toHaveBeenCalled();
    expect(selectAgents).toHaveBeenCalledWith(["codex", "cursor"]);
    expect(selectBundleItemChoices).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          label: "core: skills/wdd",
        }),
        expect.objectContaining({
          label: "sandbox: skills/audit",
        }),
      ],
      [],
      "install",
    );
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# wdd\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "audit", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# audit\n");
  });

  it("replaces existing items when selecting source-scoped bundle items", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) =>
        choices
          .filter((choice) => choice.label.endsWith("core: skills/review"))
          .map((choice) => choice.value),
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    await run(
      [
        "add",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "codex",
        "--include",
        "skills/review",
        "--include",
        "skills/wdd",
      ],
      {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      },
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--select-items"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Applied core for codex: skills/review");

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# review\n");
    expect(
      pathExists(path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const repoFingerprint = detectGitContext({
      cwd: repoRoot,
    })!.repoFingerprint;
    expect(registry.repos[repoFingerprint]?.desired_state).toEqual([
      {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/review"],
        protocol: "https",
      },
    ]);
  });

  it("removes an existing source-scoped bundle when all of its items are deselected", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    let initiallySelectedLabels: string[] = [];
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (
        choices: Array<{ value: string; label: string }>,
        selectedValues: string[],
      ) => {
        initiallySelectedLabels = choices
          .filter((choice) => selectedValues.includes(choice.value))
          .map((choice) => choice.label);

        return choices
          .filter((choice) => choice.label === "sandbox: skills/review")
          .map((choice) => choice.value);
      },
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/review/SKILL.md",
      "# sandbox review\n",
    );
    await run(
      [
        "add",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "codex",
        "--include",
        "skills/review",
        "--include",
        "skills/wdd",
      ],
      {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      },
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--select-items"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Removed core\nApplied sandbox for codex: skills/review");

    // Then
    expect(selectBundle).not.toHaveBeenCalled();
    expect(initiallySelectedLabels).toEqual([
      "core: skills/review",
      "core: skills/wdd",
    ]);
    expect(
      pathExists(path.join(repoRoot, ".agents", "skills", "wdd", "SKILL.md")),
    ).toBe(false);
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# sandbox review\n");
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const repoFingerprint = detectGitContext({
      cwd: repoRoot,
    })!.repoFingerprint;
    expect(registry.repos[repoFingerprint]?.desired_state).toEqual([
      {
        bundle: "sandbox",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/review"],
        protocol: "https",
      },
    ]);
  });

  it("keeps other agents when a partial-agent source-scoped item selection deselects a bundle", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const selectAgents = vi.fn().mockResolvedValue(["codex"]);
    const selectBundle = vi.fn(async () => {
      throw new Error("selectBundle should not be called");
    });
    const selectBundleItemChoices = vi.fn(
      async (choices: Array<{ value: string; label: string }>) =>
        choices
          .filter((choice) => choice.label === "sandbox: skills/audit")
          .map((choice) => choice.value),
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/review/SKILL.md",
      "# codex review\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".cursor/skills/review/SKILL.md",
      "# cursor review\n",
    );
    writeManifest(homeDir, "github.com/sjquant/ghosts", "sandbox", {
      name: "sandbox",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "sandbox",
      ".agents/skills/audit/SKILL.md",
      "# audit\n",
    );
    await run(
      [
        "add",
        "github.com/sjquant/ghosts",
        "core",
        "--agent",
        "codex",
        "--agent",
        "cursor",
        "--include",
        "skills/review",
      ],
      {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      },
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--select-items"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({
          selectAgents,
          selectBundle,
          selectBundleItemChoices,
        }),
      }),
    ).resolves.toBe("Applied sandbox for codex: skills/audit");

    // Then
    expect(selectAgents).toHaveBeenCalledWith(["codex", "cursor"]);
    expect(selectBundle).not.toHaveBeenCalled();
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# codex review\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".cursor", "skills", "review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# cursor review\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "audit", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# audit\n");
    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const repoFingerprint = detectGitContext({
      cwd: repoRoot,
    })!.repoFingerprint;
    expect(registry.repos[repoFingerprint]?.desired_state).toEqual([
      {
        bundle: "core",
        source: "github.com/sjquant/ghosts",
        tools: ["codex", "cursor"],
        items: ["skills/review"],
        protocol: "https",
      },
      {
        bundle: "sandbox",
        source: "github.com/sjquant/ghosts",
        tools: ["codex"],
        items: ["skills/audit"],
        protocol: "https",
      },
    ]);
  });

  it("uses an explicit agent to narrow source-scoped bundle selection", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const selectAgents = vi.fn();
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "core",
      source: "github.com/sjquant/ghosts",
    });
    writeManifest(homeDir, "github.com/sjquant/ghosts", "core", {
      name: "core",
      tools: {
        codex: { skills: { path: ".agents/skills" } },
        cursor: { skills: { path: ".cursor/skills" } },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/sjquant/ghosts",
      "core",
      ".agents/skills/wdd/SKILL.md",
      "# wdd\n",
    );

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--agent", "codex"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectAgents, selectBundle }),
      }),
    ).resolves.toBe("Applied core for codex");

    // Then
    expect(selectAgents).not.toHaveBeenCalled();
    expect(selectBundle).toHaveBeenCalledWith("github.com/sjquant/ghosts", [
      "codex",
    ]);
  });

  it("keeps the selected source-scoped bundle when a ref selector is requested", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      source: "github.com/sjquant/ghosts",
      bundle: "core",
      manifest: {
        tools: { codex: { skills: { path: ".agents/skills" } } },
      },
      files: {
        ".agents/skills/wdd/SKILL.md": "# wdd\n",
      },
    });
    runGit(remoteSource.remoteRepoPath, ["checkout", "-b", "stable"]);
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "core",
      source: "github.com/sjquant/ghosts",
    });

    // When
    await expect(
      run(["add", "sjquant/ghosts", "--ref", "stable"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectBundle }),
      }),
    ).resolves.toBe("Applied core for codex");

    // Then
    expect(selectBundle).toHaveBeenCalledWith("github.com/sjquant/ghosts");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "core",
      source: "github.com/sjquant/ghosts",
      protocol: "https",
      ref: "stable",
      resolved_ref: "stable",
      resolved_commit: remoteSource.initialCommit,
    });
  });

  it("selects from the requested cached source when duplicate bundle names exist", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# first\n",
    );
    writeManifest(homeDir, "github.com/other/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/other/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# second\n",
    );
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "react-expert",
      source: "github.com/other/ai-vault",
    });

    // When
    await expect(
      run(["add", "github.com/other/ai-vault"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectBundle }),
      }),
    ).resolves.toBe("Applied react-expert for claude-code");

    // Then
    expect(selectBundle).toHaveBeenCalledWith("github.com/other/ai-vault");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# second\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: "github.com/other/ai-vault",
      protocol: "https",
    });
  });

  it("records the requested SSH protocol when source-scoped selection is used", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    const selectBundle = vi.fn().mockResolvedValue({
      bundle: "react-expert",
      source: "github.com/user/ai-vault",
    });

    // When
    await expect(
      run(["add", "github.com/user/ai-vault", "--ssh"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub({ selectBundle }),
      }),
    ).resolves.toBe("Applied react-expert for claude-code");

    // Then
    expect(selectBundle).toHaveBeenCalledWith("github.com/user/ai-vault");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: "github.com/user/ai-vault",
      protocol: "ssh",
    });
  });

  it("applies a cached bundle into the current repository and records ownership", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );

    // When
    await expect(
      run(["add", "react-expert"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied react-expert for claude-code");

    // Then
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(path.join(repoRoot, ".git", "info", "exclude"), "utf8"),
    ).toContain(".claude/skills/react/SKILL.md");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).worktrees,
    ).toHaveProperty(
      Object.keys(
        readRegistryFile(path.join(homeDir, ".skul", "registry.json"))
          .worktrees,
      )[0],
    );
  });

  it("persists remote revision metadata when a cached bundle is added by name", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      bundle: "react-expert",
      manifest: {
        name: "react-expert",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/react/SKILL.md": "# react\n",
      },
    });

    // When
    await expect(
      run(["add", remoteSource.bundle], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied react-expert for claude-code");

    // Then
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: remoteSource.source,
      protocol: "https",
      resolved_ref: "main",
      resolved_commit: remoteSource.initialCommit,
    });
  });

  it("refreshes a cached remote source before source-scoped add", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      bundle: "react-expert",
      manifest: {
        name: "react-expert",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/react/SKILL.md": "# initial\n",
      },
    });
    const updatedCommit = updateRemoteBundleSource(
      remoteSource.remoteRepoPath,
      remoteSource.bundle,
      {
        ".claude/skills/react/SKILL.md": "# refreshed\n",
      },
    );

    // When
    await expect(
      run(["add", remoteSource.source, remoteSource.bundle], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied react-expert for claude-code (Updated)");

    // Then
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# refreshed\n");
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: remoteSource.source,
      protocol: "https",
      resolved_ref: "main",
      resolved_commit: updatedCommit,
    });
  });

  it("preserves a cached SSH source when refreshing a bundle added by name", async () => {
    // Given: a cached remote bundle whose origin uses SSH
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      bundle: "react-expert",
      manifest: {
        name: "react-expert",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/react/SKILL.md": "# react\n",
      },
    });
    const cachedSourceDir = path.join(
      homeDir,
      ".skul",
      "library",
      ...remoteSource.source.split("/"),
    );
    runGit(cachedSourceDir, [
      "remote",
      "set-url",
      "origin",
      "git@github.com:user/ai-vault.git",
    ]);
    const sshCommandPath = path.join(homeDir, "git-ssh");
    fs.writeFileSync(
      sshCommandPath,
      `#!/bin/sh\nexec git-upload-pack '${remoteSource.remoteRepoPath}'\n`,
    );
    fs.chmodSync(sshCommandPath, 0o755);
    const previousGitSshCommand = process.env.GIT_SSH_COMMAND;
    process.env.GIT_SSH_COMMAND = sshCommandPath;

    // When: the cached bundle is added again without an explicit ref
    try {
      await expect(
        run(["add", remoteSource.bundle], {
          homeDir,
          cwd: repoRoot,
          prompts: createPromptClientStub(),
        }),
      ).resolves.toBe("Applied react-expert for claude-code");
    } finally {
      if (previousGitSshCommand === undefined) {
        delete process.env.GIT_SSH_COMMAND;
      } else {
        process.env.GIT_SSH_COMMAND = previousGitSshCommand;
      }
    }

    // Then: the refreshed registry keeps the cached SSH transport
    expect(
      readRegistryFile(path.join(homeDir, ".skul", "registry.json")).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: remoteSource.source,
      protocol: "ssh",
      resolved_ref: "main",
      resolved_commit: remoteSource.initialCommit,
    });
  });

  it("upgrades a legacy source-less entry to the refreshed source protocol on bundle-only add", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    const remoteSource = createRemoteBundleSource(homeDir, {
      bundle: "react-expert",
      manifest: {
        name: "react-expert",
        tools: { "claude-code": { skills: { path: ".claude/skills" } } },
      },
      files: {
        ".claude/skills/react/SKILL.md": "# react\n",
      },
    });
    const registryFile = path.join(homeDir, ".skul", "registry.json");
    const gitContext = detectGitContext({ cwd: repoRoot })!;
    const registry = upsertRepoState(
      createEmptyRegistry(),
      gitContext.repoFingerprint,
      {
        repo_root: fs.realpathSync.native(repoRoot),
        desired_state: [{ bundle: remoteSource.bundle, protocol: "https" }],
      },
    );
    writeRegistryFile(registryFile, registry);

    // When
    await expect(
      run(["add", remoteSource.bundle], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied react-expert for claude-code");

    // Then
    expect(
      readRegistryFile(registryFile).repos[
        detectGitContext({ cwd: repoRoot })!.repoFingerprint
      ]?.desired_state,
    ).toContainEqual({
      bundle: "react-expert",
      source: remoteSource.source,
      protocol: "https",
      resolved_ref: "main",
      resolved_commit: remoteSource.initialCommit,
    });
  });

  it("coexists with a previously added bundle for the same tool", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": {
          skills: { path: ".claude/skills" },
          commands: { path: ".claude/commands" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/commands/review.md",
      "# review\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "next-expert", {
      name: "next-expert",
      tools: { "claude-code": { skills: { path: ".claude/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "next-expert",
      ".claude/skills/next/SKILL.md",
      "# next\n",
    );
    await run(["add", "react-expert"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });

    // When
    await expect(
      run(["add", "next-expert"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied next-expert for claude-code");

    // Then: both bundles coexist on disk
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "commands", "review.md"),
        "utf8",
      ),
    ).toBe("# review\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "next", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# next\n");
    const excludeFile = fs.readFileSync(
      path.join(repoRoot, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeFile).toContain(".claude/skills/react/SKILL.md");
    expect(excludeFile).toContain(".claude/commands/review.md");
    expect(excludeFile).toContain(".claude/skills/next/SKILL.md");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const worktree = registry.worktrees[Object.keys(registry.worktrees)[0]];
    expect(worktree.materialized_state).toMatchObject({
      bundles: {
        "react-expert": {
          tools: {
            "claude-code": {
              files: expect.arrayContaining([".claude/skills/react/SKILL.md"]),
            },
          },
        },
        "next-expert": {
          tools: { "claude-code": { files: [".claude/skills/next/SKILL.md"] } },
        },
      },
    });
  });

  it("coexists with a previously added bundle targeting a different tool", async () => {
    // Given
    const homeDir = createHomeDir();
    const repoRoot = createRepository();
    writeManifest(homeDir, "github.com/user/ai-vault", "react-expert", {
      name: "react-expert",
      tools: {
        "claude-code": {
          skills: { path: ".claude/skills" },
          commands: { path: ".claude/commands" },
        },
      },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/skills/react/SKILL.md",
      "# react\n",
    );
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "react-expert",
      ".claude/commands/review.md",
      "# review\n",
    );
    writeManifest(homeDir, "github.com/user/ai-vault", "repo-standards", {
      name: "repo-standards",
      tools: { codex: { skills: { path: ".agents/skills" } } },
    });
    writeBundleFile(
      homeDir,
      "github.com/user/ai-vault",
      "repo-standards",
      ".agents/skills/next-task/SKILL.md",
      "# next task\n",
    );
    await run(["add", "react-expert"], {
      homeDir,
      cwd: repoRoot,
      prompts: createPromptClientStub(),
    });

    // When
    await expect(
      run(["add", "repo-standards"], {
        homeDir,
        cwd: repoRoot,
        prompts: createPromptClientStub(),
      }),
    ).resolves.toBe("Applied repo-standards for codex");

    // Then: both bundles coexist on disk
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "skills", "react", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# react\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".claude", "commands", "review.md"),
        "utf8",
      ),
    ).toBe("# review\n");
    expect(
      fs.readFileSync(
        path.join(repoRoot, ".agents", "skills", "next-task", "SKILL.md"),
        "utf8",
      ),
    ).toBe("# next task\n");
    const excludeFile = fs.readFileSync(
      path.join(repoRoot, ".git", "info", "exclude"),
      "utf8",
    );
    expect(excludeFile).toContain(".claude/skills/react/SKILL.md");
    expect(excludeFile).toContain(".agents/skills/next-task/SKILL.md");

    const registry = readRegistryFile(
      path.join(homeDir, ".skul", "registry.json"),
    );
    const repo = registry.repos[Object.keys(registry.repos)[0]];
    const worktree = registry.worktrees[Object.keys(registry.worktrees)[0]];
    expect(repo.desired_state).toEqual(
      expect.arrayContaining([
        {
          bundle: "react-expert",
          source: "github.com/user/ai-vault",
          protocol: "https",
        },
        {
          bundle: "repo-standards",
          source: "github.com/user/ai-vault",
          protocol: "https",
        },
      ]),
    );
    expect(worktree.materialized_state).toMatchObject({
      bundles: {
        "react-expert": {
          tools: {
            "claude-code": {
              files: expect.arrayContaining([".claude/skills/react/SKILL.md"]),
            },
          },
        },
        "repo-standards": {
          tools: { codex: { files: [".agents/skills/next-task/SKILL.md"] } },
        },
      },
    });
  });
});
